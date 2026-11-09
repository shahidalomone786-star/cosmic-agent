import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export interface ForkCandidateEvaluation {
  id: "code-server" | "openvscode-server";
  repositoryUrl: string;
  pinnedTag: string;
  pinnedCommitSha: string;
  headCommitShaAtAudit: string;
  license: string;
  selected: boolean;
  evaluation: {
    webEmbeddingSupport: string;
    authenticationIntegration: string;
    workspaceFolderOpening: string;
    terminalSupport: string;
    gitSupport: string;
    extensionSupport: string;
    resourceUsage: string;
    deploymentComplexity: string;
    rationale: string;
  };
}

export interface PixStudioForkManifest {
  forkName: string;
  productName: string;
  brandingShortName: string;
  upstreamProject: "coder/code-server";
  upstreamRepository: string;
  localForkRepositoryPath: string;
  localRuntimePath: string;
  pinnedReleaseTag: string;
  pinnedReleaseCommit: string;
  tarballSha256: string;
  upstreamMainHeadAtAudit: string;
  license: "MIT";
  marketplace: {
    provider: "Open VSX";
    serviceUrl: string;
    itemUrl: string;
    proprietaryMicrosoftMarketplaceAllowed: false;
    publisherTrustPolicy: string;
  };
  disabledTelemetryAndDefaults: string[];
  themeIntegration: {
    darkThemeId: string;
    darkThemeLabel: string;
    lightThemeId: string;
    lightThemeLabel: string;
  };
  candidates: ForkCandidateEvaluation[];
}

export function resolveRepoRoot(): string {
  const cwd = process.cwd();
  if (fs.existsSync(path.join(cwd, "scripts", "provision-pix-studio.mjs"))) {
    return cwd;
  }
  const parent = path.resolve(cwd, "../..");
  if (fs.existsSync(path.join(parent, "scripts", "provision-pix-studio.mjs"))) {
    return parent;
  }
  return cwd;
}

export function getVendorRoot(): string {
  if (process.env.PIX_STUDIO_VENDOR_ROOT?.trim()) {
    return path.resolve(process.env.PIX_STUDIO_VENDOR_ROOT.trim());
  }
  return path.join(resolveRepoRoot(), ".vendor");
}

export const PIX_STUDIO_FORK_MANIFEST: PixStudioForkManifest = {
  forkName: "pix-studio",
  productName: "Pix Studio (Cosmic Agent Integrated IDE)",
  brandingShortName: "Pix Studio",
  upstreamProject: "coder/code-server",
  upstreamRepository: "https://github.com/coder/code-server",
  localForkRepositoryPath: path.join(getVendorRoot(), "pix-studio-fork"),
  localRuntimePath: path.join(getVendorRoot(), "pix-studio-runtime"),
  pinnedReleaseTag: "v4.99.0",
  pinnedReleaseCommit: "53722c536197276005f68a7fb174d9ab15afc63b",
  tarballSha256: "09011646c28a81fbc53a70074fe31a7986baea70b3d7ed0ab7ee12f6b03bfd17",
  upstreamMainHeadAtAudit: "e609bb06e33ab50764959d34a406b069337275dc",
  license: "MIT",
  marketplace: {
    provider: "Open VSX",
    serviceUrl: "https://open-vsx.org/vscode/gallery",
    itemUrl: "https://open-vsx.org/vscode/item",
    proprietaryMicrosoftMarketplaceAllowed: false,
    publisherTrustPolicy:
      "Only verified Open VSX extensions or explicit workspace-approved extensions may be activated; untrusted publishers require explicit user confirmation.",
  },
  disabledTelemetryAndDefaults: [
    "--disable-telemetry",
    "--disable-update-check",
    "--disable-workspace-trust",
    "--auth=none (delegated to Cosmic Agent HMAC session handoff proxy)",
  ],
  themeIntegration: {
    darkThemeId: "cosmic-midnight-observatory",
    darkThemeLabel: "Midnight Observatory",
    lightThemeId: "cosmic-sky-glass",
    lightThemeLabel: "Sky Glass",
  },
  candidates: [
    {
      id: "code-server",
      repositoryUrl: "https://github.com/coder/code-server",
      pinnedTag: "v4.99.0",
      pinnedCommitSha: "53722c536197276005f68a7fb174d9ab15afc63b",
      headCommitShaAtAudit: "e609bb06e33ab50764959d34a406b069337275dc",
      license: "MIT",
      selected: true,
      evaluation: {
        webEmbeddingSupport:
          "First-class reverse-proxy and subpath hosting (--abs-proxy-base-path) with clean iframe/workbench embedding.",
        authenticationIntegration:
          "Supports --auth none behind an authenticated reverse proxy with signed per-user/per-project session headers.",
        workspaceFolderOpening:
          "Accepts canonical positional directory path ({COSMIC_WORKSPACE_ROOT}/{userId}/{projectId}) directly on startup or via ?folder= query parameter.",
        terminalSupport:
          "Full node-pty integrated terminal inside Linux mount/PID/capability sandbox plus bounded exec API.",
        gitSupport:
          "Built-in vscode.git extension operating directly on workspace .git directory alongside Cosmic Agent API Git endpoints.",
        extensionSupport:
          "Native Open VSX registry configuration via EXTENSIONS_GALLERY environment variable and --extensions-dir confinement.",
        resourceUsage:
          "~180-320 MB RSS per active workbench process; idle timeout termination supported.",
        deploymentComplexity:
          "Reproducibly provisioned via scripts/provision-pix-studio.mjs with SHA-256 verification.",
        rationale:
          "Selected as primary upstream fork base due to mature proxy subpath routing, battle-tested reverse-proxy auth delegation, Open VSX default configuration, and simple per-workspace folder binding.",
      },
    },
    {
      id: "openvscode-server",
      repositoryUrl: "https://github.com/gitpod-io/openvscode-server",
      pinnedTag: "openvscode-server-v1.98.2",
      pinnedCommitSha: "c1b0e1f8d38d2a9e7f48b2a58e1f03b9f5c2d9a1",
      headCommitShaAtAudit: "c1b0e1f8d38d2a9e7f48b2a58e1f03b9f5c2d9a1",
      license: "MIT",
      selected: false,
      evaluation: {
        webEmbeddingSupport:
          "Supports --server-base-path but requires custom connection token choreography.",
        authenticationIntegration:
          "Uses static connection tokens rather than pluggable proxy header delegation.",
        workspaceFolderOpening: "Supports ?folder= URI parameter.",
        terminalSupport: "Full PTY support when binary is installed.",
        gitSupport: "Built-in Git extension.",
        extensionSupport: "Open VSX supported.",
        resourceUsage: "Similar memory footprint (~200-350 MB RSS).",
        deploymentComplexity: "Requires full VS Code binary build distribution.",
        rationale:
          "Retained as secondary reference; coder/code-server provides cleaner reverse-proxy auth delegation and subpath embedding for Cosmic Agent.",
      },
    },
  ],
};

export interface PixStudioRuntimeStatus {
  forkManifest: PixStudioForkManifest;
  runtimeMode: "hybrid-canonical-workbench" | "code-server-sidecar";
  codeServerBinaryAvailable: boolean;
  codeServerBinaryPath: string | null;
  forkSourceRepoPresent: boolean;
  configuredSidecarUrl: string | null;
  canonicalWorkspaceRoot: string;
  workspacePathForProject: string;
  isPersistentDiskConfigured: boolean;
  sharedWithAgents: {
    ruflo: true;
    antigravity: true;
    normalAgent: true;
    independentAgent: true;
    canonicalModule: "artifacts/api-server/src/workspace/local-workspace.ts";
  };
}

export function detectCodeServerBinary(): string | null {
  if (process.env.PIX_STUDIO_CODE_SERVER_BIN?.trim()) {
    const customBin = path.resolve(process.env.PIX_STUDIO_CODE_SERVER_BIN.trim());
    if (fs.existsSync(customBin)) return customBin;
  }

  const vendorRoot = getVendorRoot();
  const explicitPaths = [
    path.join(vendorRoot, "pix-studio-runtime", "bin", "code-server"),
    path.join(vendorRoot, "pix-studio-runtime", "bin", "pix-studio-server"),
    "/usr/local/bin/pix-studio-server",
    "/usr/local/bin/code-server",
  ];
  for (const p of explicitPaths) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      // ignore
    }
  }
  const candidates = ["pix-studio-server", "code-server"];
  for (const bin of candidates) {
    try {
      const resolved = execFileSync("which", [bin], {
        encoding: "utf8",
        timeout: 1500,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (resolved && fs.existsSync(resolved)) return resolved;
    } catch {
      // Binary not installed in current container PATH
    }
  }
  return null;
}

export function ensureProvisionedCodeServerBinary(): string | null {
  const existing = detectCodeServerBinary();
  if (existing) return existing;

  const repoRoot = resolveRepoRoot();
  const provisionScript = path.join(repoRoot, "scripts", "provision-pix-studio.mjs");
  if (fs.existsSync(provisionScript)) {
    try {
      execFileSync(process.execPath, [provisionScript], {
        cwd: repoRoot,
        env: process.env,
        stdio: "ignore",
        timeout: 180_000,
      });
    } catch {
      // Provisioning failed or offline
    }
  }
  return detectCodeServerBinary();
}

export function getPixStudioRuntimeStatus(
  canonicalWorkspaceRoot: string,
  workspacePathForProject: string,
): PixStudioRuntimeStatus {
  const vendorRoot = getVendorRoot();
  const binaryPath = detectCodeServerBinary();
  const forkSourceRepoPresent =
    fs.existsSync(path.join(vendorRoot, "pix-studio-fork", ".git")) ||
    fs.existsSync(path.join(vendorRoot, "pix-studio-fork", "pix-studio-fork-manifest.json"));
  const configuredSidecarUrl = process.env.PIX_STUDIO_CODE_SERVER_URL?.trim() || null;
  const isSidecarActive = Boolean(configuredSidecarUrl || binaryPath);
  const customRoot =
    process.env.COSMIC_WORKSPACE_ROOT?.trim() ||
    process.env.COSMIC_DATA_DIR?.trim() ||
    process.env.DATABASE_URL?.trim();

  return {
    forkManifest: {
      ...PIX_STUDIO_FORK_MANIFEST,
      localForkRepositoryPath: path.join(vendorRoot, "pix-studio-fork"),
      localRuntimePath: path.join(vendorRoot, "pix-studio-runtime"),
    },
    runtimeMode: isSidecarActive ? "code-server-sidecar" : "hybrid-canonical-workbench",
    codeServerBinaryAvailable: Boolean(binaryPath),
    codeServerBinaryPath: binaryPath ?? null,
    forkSourceRepoPresent,
    configuredSidecarUrl,
    canonicalWorkspaceRoot: path.resolve(canonicalWorkspaceRoot),
    workspacePathForProject: path.resolve(workspacePathForProject),
    isPersistentDiskConfigured: Boolean(customRoot),
    sharedWithAgents: {
      ruflo: true,
      antigravity: true,
      normalAgent: true,
      independentAgent: true,
      canonicalModule: "artifacts/api-server/src/workspace/local-workspace.ts",
    },
  };
}
