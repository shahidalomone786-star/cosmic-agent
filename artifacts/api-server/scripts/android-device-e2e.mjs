#!/usr/bin/env node
/**
 * Manual Real-Device / Emulator E2E Verification Script for Eren Android Device Host.
 * Requires:
 *  - Local `adb` in PATH and an attached USB device (USB Debugging enabled) or running Android emulator.
 *  - Running Eren server (default http://localhost:3000) and authenticated cookie/session or host pairing.
 *
 * Usage:
 *   EREN_SERVER_URL=http://localhost:3000 EREN_SESSION_TOKEN=<token> node artifacts/api-server/scripts/android-device-e2e.mjs
 */

import { spawn } from "node:child_process";
import process from "node:process";

const serverUrl = (process.env.EREN_SERVER_URL || "http://127.0.0.1:3000").replace(/\/+$/, "");
const sessionToken = process.env.EREN_SESSION_TOKEN || "";

async function run() {
  if (!sessionToken) {
    console.error("Set EREN_SESSION_TOKEN to a valid authenticated Eren session token before running real-device E2E.");
    process.exit(1);
  }

  console.log(`[e2e] Checking local host diagnostics via npx tsx packages/eren-android-host/src/cli.ts doctor...`);
  const code = await new Promise((resolve) => {
    const child = spawn("npx", ["tsx", "packages/eren-android-host/src/cli.ts", "doctor"], {
      stdio: "inherit",
    });
    child.on("exit", resolve);
  });
  if (code !== 0) {
    console.warn("[e2e] doctor returned non-zero status; ensure adb & an online device are attached.");
  }

  const pairRes = await fetch(`${serverUrl}/api/eren/android/hosts/pair`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-cosmic-session": sessionToken,
    },
    body: JSON.stringify({ hostNameHint: "Real-Device-E2E" }),
  });
  if (!pairRes.ok) {
    throw new Error(`Failed creating pairing code: HTTP ${pairRes.status}`);
  }
  const pairBody = await pairRes.json();
  console.log(`[e2e] Generated pairing code: ${pairBody.pairingCode}`);
  console.log(`[e2e] Run locally: npx tsx packages/eren-android-host/src/cli.ts pair --server ${serverUrl} --code ${pairBody.pairingCode}`);
  console.log(`[e2e] Then start relay: npx tsx packages/eren-android-host/src/cli.ts connect --server ${serverUrl}`);
}

run().catch((err) => {
  console.error("[e2e] Error:", err);
  process.exit(1);
});
