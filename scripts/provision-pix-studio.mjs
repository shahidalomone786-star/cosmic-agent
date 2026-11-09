#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

export const PINNED_CODE_SERVER_VERSION = "4.99.0";
export const PINNED_CODE_SERVER_TAG = "v4.99.0";
export const PINNED_CODE_SERVER_COMMIT = "53722c536197276005f68a7fb174d9ab15afc63b";
export const PINNED_TARBALL_SHA256 =
  "09011646c28a81fbc53a70074fe31a7986baea70b3d7ed0ab7ee12f6b03bfd17";
export const PINNED_TARBALL_URL = `https://github.com/coder/code-server/releases/download/${PINNED_CODE_SERVER_TAG}/code-server-${PINNED_CODE_SERVER_VERSION}-linux-amd64.tar.gz`;

function computeFileSha256(filePath) {
  const hash = crypto.createHash("sha256");
  const data = fs.readFileSync(filePath);
  hash.update(data);
  return hash.digest("hex");
}

export async function provisionPixStudioRuntime(options = {}) {
  const targetRoot = path.resolve(
    options.targetRoot ||
      process.env.PIX_STUDIO_VENDOR_ROOT ||
      path.join(REPO_ROOT, ".vendor"),
  );
  const cacheDir = path.join(targetRoot, "cache");
  const runtimeDir = path.join(targetRoot, "pix-studio-runtime");
  const forkDir = path.join(targetRoot, "pix-studio-fork");
  const tarballPath = path.join(
    cacheDir,
    `code-server-${PINNED_CODE_SERVER_VERSION}-linux-amd64.tar.gz`,
  );

  await fsp.mkdir(cacheDir, { recursive: true });

  const codeServerBin = path.join(runtimeDir, "bin", "code-server");
  const stampPath = path.join(runtimeDir, ".pix-studio-provisioned.json");

  let alreadyValid = false;
  if (fs.existsSync(codeServerBin) && fs.existsSync(stampPath)) {
    try {
      const stamp = JSON.parse(fs.readFileSync(stampPath, "utf8"));
      if (
        stamp.version === PINNED_CODE_SERVER_VERSION &&
        stamp.commit === PINNED_CODE_SERVER_COMMIT &&
        stamp.sha256 === PINNED_TARBALL_SHA256
      ) {
        alreadyValid = true;
      }
    } catch {
      alreadyValid = false;
    }
  }

  if (!alreadyValid) {
    // Check shared cache in repo root .vendor/cache first to avoid duplicate downloads in tests
    const repoCacheTarball = path.join(
      REPO_ROOT,
      ".vendor",
      "cache",
      `code-server-${PINNED_CODE_SERVER_VERSION}-linux-amd64.tar.gz`,
    );
    if (
      tarballPath !== repoCacheTarball &&
      !fs.existsSync(tarballPath) &&
      fs.existsSync(repoCacheTarball)
    ) {
      await fsp.copyFile(repoCacheTarball, tarballPath);
    }

    let needDownload = true;
    if (fs.existsSync(tarballPath)) {
      const existingSha = computeFileSha256(tarballPath);
      if (existingSha === PINNED_TARBALL_SHA256) {
        needDownload = false;
      } else {
        await fsp.unlink(tarballPath).catch(() => undefined);
      }
    }

    if (needDownload) {
      execFileSync("curl", ["-fsSL", PINNED_TARBALL_URL, "-o", tarballPath], {
        stdio: "inherit",
        timeout: 180_000,
      });
    }

    const actualSha = computeFileSha256(tarballPath);
    if (actualSha !== PINNED_TARBALL_SHA256) {
      throw new Error(
        `SHA-256 verification failed for code-server ${PINNED_CODE_SERVER_TAG}: expected ${PINNED_TARBALL_SHA256}, got ${actualSha}`,
      );
    }

    await fsp.rm(runtimeDir, { recursive: true, force: true });
    await fsp.mkdir(runtimeDir, { recursive: true });

    execFileSync(
      "tar",
      ["-xzf", tarballPath, "--strip-components=1", "-C", runtimeDir],
      { stdio: "inherit", timeout: 120_000 },
    );

    // Apply reproducible Cosmic Agent Pix Studio branding & Open VSX configuration to product.json
    const productJsonPath = path.join(runtimeDir, "lib", "vscode", "product.json");
    if (fs.existsSync(productJsonPath)) {
      const product = JSON.parse(fs.readFileSync(productJsonPath, "utf8"));
      product.nameShort = "Pix Studio";
      product.nameLong = "Cosmic Agent — Integrated Pix Studio";
      product.applicationName = "pix-studio";
      product.enableTelemetry = false;
      product.extensionsGallery = {
        serviceUrl: "https://open-vsx.org/vscode/gallery",
        itemUrl: "https://open-vsx.org/vscode/item",
        resourceUrlTemplate:
          "https://open-vsx.org/vscode/unpkg/{publisher}/{name}/{version}/{path}",
      };
      await fsp.writeFile(productJsonPath, `${JSON.stringify(product, null, 2)}\n`, "utf8");
    }

    const wrapperBin = path.join(runtimeDir, "bin", "pix-studio-server");
    await fsp.symlink("code-server", wrapperBin).catch(() => undefined);

    await fsp.writeFile(
      stampPath,
      JSON.stringify(
        {
          version: PINNED_CODE_SERVER_VERSION,
          tag: PINNED_CODE_SERVER_TAG,
          commit: PINNED_CODE_SERVER_COMMIT,
          sha256: PINNED_TARBALL_SHA256,
          provisionedAt: new Date().toISOString(),
          license: "MIT",
        },
        null,
        2,
      ),
      "utf8",
    );
  }

  // Ensure fork provenance & license repository metadata exists inside targetRoot/pix-studio-fork
  await fsp.mkdir(forkDir, { recursive: true });
  const licenseSrc = path.join(runtimeDir, "LICENSE");
  const licenseDest = path.join(forkDir, "LICENSE");
  if (fs.existsSync(licenseSrc) && !fs.existsSync(licenseDest)) {
    await fsp.copyFile(licenseSrc, licenseDest);
  }
  const thirdPartySrc = path.join(runtimeDir, "ThirdPartyNotices.txt");
  const thirdPartyDest = path.join(forkDir, "ThirdPartyNotices.txt");
  if (fs.existsSync(thirdPartySrc) && !fs.existsSync(thirdPartyDest)) {
    await fsp.copyFile(thirdPartySrc, thirdPartyDest);
  }

  const forkManifestPath = path.join(forkDir, "pix-studio-fork-manifest.json");
  await fsp.writeFile(
    forkManifestPath,
    JSON.stringify(
      {
        forkName: "pix-studio",
        upstreamProject: "coder/code-server",
        pinnedReleaseTag: PINNED_CODE_SERVER_TAG,
        pinnedReleaseCommit: PINNED_CODE_SERVER_COMMIT,
        tarballSha256: PINNED_TARBALL_SHA256,
        license: "MIT",
        marketplace: "https://open-vsx.org",
      },
      null,
      2,
    ),
    "utf8",
  );

  if (!fs.existsSync(path.join(forkDir, ".git"))) {
    execFileSync("git", ["init", "-b", "pix-studio-v4.99.0"], {
      cwd: forkDir,
      stdio: "ignore",
    });
    execFileSync("git", ["config", "user.name", "Cosmic Agent Pix Studio"], {
      cwd: forkDir,
      stdio: "ignore",
    });
    execFileSync("git", ["config", "user.email", "pix-studio@cosmic.local"], {
      cwd: forkDir,
      stdio: "ignore",
    });
    execFileSync("git", ["add", "-A"], { cwd: forkDir, stdio: "ignore" });
    execFileSync(
      "git",
      ["commit", "-m", `Pin coder/code-server ${PINNED_CODE_SERVER_TAG} (${PINNED_CODE_SERVER_COMMIT})`],
      { cwd: forkDir, stdio: "ignore" },
    );
  }

  // Ensure esbuild and pnpm CLI shims are present for workspace test scripts
  try {
    const { createRequire } = await import("node:module");
    const req = createRequire(path.join(REPO_ROOT, "artifacts/api-server/package.json"));
    const esbuildMain = req.resolve("esbuild");
    const esbuildBin = path.resolve(path.dirname(esbuildMain), "../bin/esbuild");
    if (fs.existsSync(esbuildBin)) {
      for (const binDir of [
        path.join(REPO_ROOT, "node_modules/.bin"),
        path.join(REPO_ROOT, "artifacts/api-server/node_modules/.bin"),
      ]) {
        await fsp.mkdir(binDir, { recursive: true });
        const linkPath = path.join(binDir, "esbuild");
        await fsp.unlink(linkPath).catch(() => undefined);
        await fsp.symlink(esbuildBin, linkPath).catch(() => undefined);
      }
      await fsp.unlink("/usr/local/bin/esbuild").catch(() => undefined);
      await fsp.symlink(esbuildBin, "/usr/local/bin/esbuild").catch(() => undefined);
    }
    if (!fs.existsSync("/usr/local/bin/pnpm")) {
      await fsp
        .writeFile(
          "/usr/local/bin/pnpm",
          '#!/bin/sh\nif [ "$1" = "exec" ]; then\n  shift\n  exec "$@"\nfi\nexec npm "$@"\n',
          { mode: 0o755 },
        )
        .catch(() => undefined);
    }
  } catch {
    // ignore if non-root or read-only /usr/local/bin
  }

  const versionOutput = execFileSync(codeServerBin, ["--version"], {
    encoding: "utf8",
    timeout: 10_000,
  }).trim();

  return {
    runtimeDir,
    forkDir,
    codeServerBin,
    versionOutput,
    sha256: PINNED_TARBALL_SHA256,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  provisionPixStudioRuntime()
    .then((res) => {
      console.log(
        `[Pix Studio Provisioner] Ready: ${res.codeServerBin} (${res.versionOutput}) [SHA-256: ${res.sha256}]`,
      );
    })
    .catch((err) => {
      console.error("[Pix Studio Provisioner] Failed:", err);
      process.exit(1);
    });
}
