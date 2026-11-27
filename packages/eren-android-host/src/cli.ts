#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectAdbStatus, discoverAdbDevices } from "./adb";
import { ErenAndroidDeviceHostClient, type PairedHostCredentials } from "./relay-client";

const CONFIG_DIR = path.join(os.homedir(), ".eren");
const CONFIG_FILE = path.join(CONFIG_DIR, "android-host.json");

function saveCredentials(creds: PairedHostCredentials): void {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(creds, null, 2), { mode: 0o600 });
}

function loadCredentials(): PairedHostCredentials {
  if (!fs.existsSync(CONFIG_FILE)) {
    throw new Error(
      `No paired Eren Android host credentials found at ${CONFIG_FILE}. Run: pair --server <url> --code <code>`,
    );
  }
  return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")) as PairedHostCredentials;
}

function readArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return undefined;
}

async function main(): Promise<void> {
  const cmd = process.argv[2] || "doctor";

  if (cmd === "pair") {
    const serverUrl = readArg("--server") || process.env.EREN_SERVER_URL;
    const pairingCode = readArg("--code") || process.env.EREN_PAIRING_CODE;
    const hostName = readArg("--name");
    if (!serverUrl || !pairingCode) {
      console.error("Usage: cli.ts pair --server <https://...> --code <PAIRING_CODE> [--name <hostName>]");
      process.exit(1);
    }
    const creds = await ErenAndroidDeviceHostClient.claimPairingCode({
      serverUrl,
      pairingCode,
      hostName,
    });
    saveCredentials(creds);
    console.log(`Paired Eren Android Device Host '${creds.hostName}' (hostId=${creds.hostId}). Saved to ${CONFIG_FILE}`);
    return;
  }

  if (cmd === "devices") {
    const adb = await detectAdbStatus();
    if (!adb.available) {
      console.error("ADB unavailable:", adb.error);
      process.exit(1);
    }
    const devices = await discoverAdbDevices();
    console.log(JSON.stringify({ adb, devices }, null, 2));
    return;
  }

  if (cmd === "doctor") {
    const creds: PairedHostCredentials = {
      serverUrl: readArg("--server") || "http://127.0.0.1:3000",
      hostId: "local-doctor",
      hostToken: "local-doctor",
      hostName: os.hostname(),
    };
    const host = new ErenAndroidDeviceHostClient(creds);
    const report = await host.runDiagnostics(readArg("--serial"));
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (cmd === "connect") {
    const creds = loadCredentials();
    const host = new ErenAndroidDeviceHostClient(creds);
    const shutdown = async () => {
      await host.stop();
      process.exit(0);
    };
    process.on("SIGINT", () => void shutdown());
    process.on("SIGTERM", () => void shutdown());
    await host.start();
    console.log(`Connected Eren Android Device Host '${creds.hostName}' (${creds.hostId}) to ${creds.serverUrl}`);
    return;
  }

  console.error(`Unknown command '${cmd}'. Supported: pair | connect | devices | doctor`);
  process.exit(1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
