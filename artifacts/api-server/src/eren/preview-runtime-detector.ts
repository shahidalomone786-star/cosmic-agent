import fsSync, { promises as fs } from "node:fs";
import path from "node:path";

export type PreviewPackageManager = "pnpm" | "yarn" | "bun" | "npm" | "pip" | "none";

export type PreviewFrameworkId =
  | "react-vite"
  | "vue-vite"
  | "svelte-vite"
  | "vite"
  | "next"
  | "nuxt"
  | "vue"
  | "angular"
  | "sveltekit"
  | "svelte"
  | "astro"
  | "remix"
  | "express"
  | "node"
  | "python-fastapi"
  | "python-flask"
  | "python-django"
  | "python-static"
  | "static-html"
  | "unknown";

export type PreviewAppKind =
  | "spa"
  | "ssr"
  | "node-server"
  | "python-server"
  | "fullstack"
  | "static";

export interface PreviewProcessLaunchPlan {
  role: "frontend" | "backend" | "fullstack" | "static";
  name: string;
  cwd: string; // workspace-relative "." or "frontend" etc.
  command: string;
  framework: PreviewFrameworkId;
  hmrSupported: boolean;
  readinessTimeoutMs: number;
  probePath: string;
}

export interface PreviewProjectRuntimeDetection {
  framework: PreviewFrameworkId;
  frameworkLabel: string;
  appKind: PreviewAppKind;
  packageManager: PreviewPackageManager;
  rootSubdir: string; // "." or relative subdir e.g. "frontend"
  backendSubdir: string | null;
  isFullStack: boolean;
  hmrSupported: boolean;
  hasPackageJson: boolean;
  hasBuildOutput: boolean;
  buildOutputDir: string | null;
  entryHtmlPath: string | null;
  missingDependencies: boolean;
  missingDependencyReason: string | null;
  installCommand: string | null;
  canStartServer: boolean;
  startPlan: PreviewProcessLaunchPlan | null;
  backendStartPlan: PreviewProcessLaunchPlan | null;
  detectedFiles: string[];
  notes: string[];
}

interface PackageJsonShape {
  name?: string;
  main?: string;
  type?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const FRONTEND_CANDIDATE_SUBDIRS = [
  ".",
  "frontend",
  "client",
  "web",
  "app",
  "apps/web",
  "apps/frontend",
  "packages/web",
  "packages/client",
];

const BACKEND_CANDIDATE_SUBDIRS = [
  "backend",
  "server",
  "api",
  "apps/api",
  "apps/backend",
  "apps/server",
  "packages/server",
  "packages/api",
];

function safeReadJson<T>(filePath: string): T | null {
  try {
    if (!fsSync.existsSync(filePath)) return null;
    const raw = fsSync.readFileSync(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function safeReadText(filePath: string, maxBytes = 64 * 1024): string {
  try {
    if (!fsSync.existsSync(filePath)) return "";
    const st = fsSync.statSync(filePath);
    if (!st.isFile()) return "";
    const raw = fsSync.readFileSync(filePath, "utf8");
    return raw.length > maxBytes ? raw.slice(0, maxBytes) : raw;
  } catch {
    return "";
  }
}

function hasAnyFile(dir: string, names: string[]): string | null {
  for (const name of names) {
    if (fsSync.existsSync(path.join(dir, name))) {
      return name;
    }
  }
  return null;
}

function detectPackageManagerInDir(dir: string, rootDir: string): PreviewPackageManager {
  for (const checkDir of [dir, rootDir]) {
    if (fsSync.existsSync(path.join(checkDir, "pnpm-lock.yaml"))) return "pnpm";
    if (fsSync.existsSync(path.join(checkDir, "yarn.lock"))) return "yarn";
    if (
      fsSync.existsSync(path.join(checkDir, "bun.lock")) ||
      fsSync.existsSync(path.join(checkDir, "bun.lockb"))
    ) {
      return "bun";
    }
    if (fsSync.existsSync(path.join(checkDir, "package-lock.json"))) return "npm";
  }
  if (fsSync.existsSync(path.join(dir, "package.json"))) return "npm";
  if (
    fsSync.existsSync(path.join(dir, "requirements.txt")) ||
    fsSync.existsSync(path.join(dir, "pyproject.toml"))
  ) {
    return "pip";
  }
  return "none";
}

function formatRunScriptCommand(
  pm: PreviewPackageManager,
  scriptName: string,
): string {
  if (pm === "pnpm") return scriptName === "start" ? "pnpm start" : `pnpm run ${scriptName}`;
  if (pm === "yarn") return scriptName === "start" ? "yarn start" : `yarn ${scriptName}`;
  if (pm === "bun") return `bun run ${scriptName}`;
  return scriptName === "start" ? "npm start" : `npm run ${scriptName}`;
}

function formatInstallCommand(pm: PreviewPackageManager, subdir: string): string | null {
  const prefix = subdir && subdir !== "." ? `cd ${subdir} && ` : "";
  if (pm === "pnpm") return `${prefix}pnpm install`;
  if (pm === "yarn") return `${prefix}yarn install`;
  if (pm === "bun") return `${prefix}bun install`;
  if (pm === "npm") return `${prefix}npm install`;
  if (pm === "pip") return `${prefix}pip install -r requirements.txt`;
  return null;
}

function checkNodeModulesMissing(
  dir: string,
  rootDir: string,
  pkg: PackageJsonShape | null,
): { missing: boolean; reason: string | null } {
  if (!pkg) return { missing: false, reason: null };
  const depCount = Object.keys(pkg.dependencies ?? {}).length;
  const devDepCount = Object.keys(pkg.devDependencies ?? {}).length;
  if (depCount + devDepCount === 0) {
    return { missing: false, reason: null };
  }
  const dirHasNm =
    fsSync.existsSync(path.join(dir, "node_modules")) &&
    (() => {
      try {
        return fsSync.readdirSync(path.join(dir, "node_modules")).length > 0;
      } catch {
        return false;
      }
    })();
  const rootHasNm =
    dir !== rootDir &&
    fsSync.existsSync(path.join(rootDir, "node_modules")) &&
    (() => {
      try {
        return fsSync.readdirSync(path.join(rootDir, "node_modules")).length > 0;
      } catch {
        return false;
      }
    })();

  if (dirHasNm || rootHasNm) {
    return { missing: false, reason: null };
  }
  const listed = [
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
  ]
    .slice(0, 5)
    .join(", ");
  return {
    missing: true,
    reason: `node_modules is missing for package.json (${listed}${depCount + devDepCount > 5 ? ", ..." : ""}).`,
  };
}

function detectNodeFrameworkInDir(
  dir: string,
  pkg: PackageJsonShape | null,
): {
  framework: PreviewFrameworkId;
  label: string;
  appKind: PreviewAppKind;
  hmrSupported: boolean;
  readinessTimeoutMs: number;
  configFile: string | null;
} | null {
  const allDeps: Record<string, string> = {
    ...(pkg?.dependencies ?? {}),
    ...(pkg?.devDependencies ?? {}),
  };
  const scripts = pkg?.scripts ?? {};
  const scriptsJoined = Object.values(scripts).join(" ").toLowerCase();

  const nextCfg = hasAnyFile(dir, ["next.config.js", "next.config.mjs", "next.config.ts", "next.config.cjs"]);
  if (nextCfg || "next" in allDeps || /\bnext\s+(?:dev|start)\b/.test(scriptsJoined)) {
    return {
      framework: "next",
      label: "Next.js",
      appKind: "ssr",
      hmrSupported: Boolean(scripts.dev || nextCfg || "next" in allDeps),
      readinessTimeoutMs: 25_000,
      configFile: nextCfg,
    };
  }

  const nuxtCfg = hasAnyFile(dir, ["nuxt.config.ts", "nuxt.config.js", "nuxt.config.mjs"]);
  if (nuxtCfg || "nuxt" in allDeps || /\bnux(?:t|i)\s+dev\b/.test(scriptsJoined)) {
    return {
      framework: "nuxt",
      label: "Nuxt",
      appKind: "ssr",
      hmrSupported: true,
      readinessTimeoutMs: 25_000,
      configFile: nuxtCfg,
    };
  }

  const angularCfg = hasAnyFile(dir, ["angular.json", ".angular.json"]);
  if (angularCfg || "@angular/core" in allDeps || /\bng\s+serve\b/.test(scriptsJoined)) {
    return {
      framework: "angular",
      label: "Angular",
      appKind: "spa",
      hmrSupported: true,
      readinessTimeoutMs: 25_000,
      configFile: angularCfg,
    };
  }

  const astroCfg = hasAnyFile(dir, ["astro.config.mjs", "astro.config.ts", "astro.config.js"]);
  if (astroCfg || "astro" in allDeps || /\bastro\s+dev\b/.test(scriptsJoined)) {
    return {
      framework: "astro",
      label: "Astro",
      appKind: "ssr",
      hmrSupported: true,
      readinessTimeoutMs: 20_000,
      configFile: astroCfg,
    };
  }

  const remixCfg = hasAnyFile(dir, ["remix.config.js", "remix.config.mjs", "remix.config.ts"]);
  if (remixCfg || "@remix-run/dev" in allDeps || "@remix-run/node" in allDeps || /\bremix\s+dev\b/.test(scriptsJoined)) {
    return {
      framework: "remix",
      label: "Remix",
      appKind: "ssr",
      hmrSupported: true,
      readinessTimeoutMs: 22_000,
      configFile: remixCfg,
    };
  }

  const svelteCfg = hasAnyFile(dir, ["svelte.config.js", "svelte.config.mjs", "svelte.config.ts"]);
  if ("@sveltejs/kit" in allDeps || /\bsvelte-kit\b/.test(scriptsJoined)) {
    return {
      framework: "sveltekit",
      label: "SvelteKit",
      appKind: "ssr",
      hmrSupported: true,
      readinessTimeoutMs: 20_000,
      configFile: svelteCfg,
    };
  }

  const viteCfg = hasAnyFile(dir, ["vite.config.ts", "vite.config.js", "vite.config.mjs", "vite.config.mts"]);
  if (viteCfg || "vite" in allDeps || /\bvite\b/.test(scriptsJoined)) {
    if ("react" in allDeps || "react-dom" in allDeps) {
      return {
        framework: "react-vite",
        label: "React + Vite",
        appKind: "spa",
        hmrSupported: true,
        readinessTimeoutMs: 18_000,
        configFile: viteCfg,
      };
    }
    if ("vue" in allDeps) {
      return {
        framework: "vue-vite",
        label: "Vue + Vite",
        appKind: "spa",
        hmrSupported: true,
        readinessTimeoutMs: 18_000,
        configFile: viteCfg,
      };
    }
    if ("svelte" in allDeps) {
      return {
        framework: "svelte-vite",
        label: "Svelte + Vite",
        appKind: "spa",
        hmrSupported: true,
        readinessTimeoutMs: 18_000,
        configFile: viteCfg,
      };
    }
    return {
      framework: "vite",
      label: "Vite",
      appKind: "spa",
      hmrSupported: true,
      readinessTimeoutMs: 18_000,
      configFile: viteCfg,
    };
  }

  if ("vue" in allDeps || "@vue/cli-service" in allDeps) {
    return {
      framework: "vue",
      label: "Vue",
      appKind: "spa",
      hmrSupported: true,
      readinessTimeoutMs: 20_000,
      configFile: hasAnyFile(dir, ["vue.config.js"]),
    };
  }

  if ("svelte" in allDeps || svelteCfg) {
    return {
      framework: "svelte",
      label: "Svelte",
      appKind: "spa",
      hmrSupported: true,
      readinessTimeoutMs: 18_000,
      configFile: svelteCfg,
    };
  }

  const hasBackendFramework =
    "express" in allDeps ||
    "fastify" in allDeps ||
    "koa" in allDeps ||
    "hono" in allDeps ||
    "@nestjs/core" in allDeps;

  if ("express" in allDeps) {
    return {
      framework: "express",
      label: "Node.js + Express",
      appKind: "node-server",
      hmrSupported: false,
      readinessTimeoutMs: 12_000,
      configFile: null,
    };
  }

  if (hasBackendFramework) {
    return {
      framework: "node",
      label: "Node.js Server",
      appKind: "node-server",
      hmrSupported: false,
      readinessTimeoutMs: 12_000,
      configFile: null,
    };
  }

  if (pkg) {
    const devOrStart = scripts.dev ?? scripts.start ?? "";
    if (devOrStart) {
      return {
        framework: "node",
        label: "Node.js Application",
        appKind: "node-server",
        hmrSupported: false,
        readinessTimeoutMs: 15_000,
        configFile: null,
      };
    }
  }

  return null;
}

function findNodeEntryScriptCommand(dir: string): { file: string; command: string; isExpress: boolean } | null {
  const candidates = [
    "server.mjs",
    "server.js",
    "server.ts",
    "app.mjs",
    "app.js",
    "app.ts",
    "index.mjs",
    "index.js",
    "index.ts",
    "src/server.ts",
    "src/server.js",
    "src/index.ts",
    "src/app.ts",
  ];
  for (const rel of candidates) {
    const abs = path.join(dir, rel);
    if (!fsSync.existsSync(abs)) continue;
    const text = safeReadText(abs, 16 * 1024);
    const looksLikeServer =
      /\bcreateServer\b|http\.Server|https\.Server|net\.createServer|\bexpress\s*\(|\bfastify\s*\(|\bHono\s*\(|\bKoa\s*\(|\.listen\s*\(|Deno\.serve|Bun\.serve/.test(
        text,
      );
    // Require verified server signals so static client scripts (e.g. app.js/app.mjs) are never misclassified as Node servers.
    if (!looksLikeServer) {
      continue;
    }
    const isTs = /\.tsx?$/i.test(rel);
    const isExpress = /\bexpress\b/i.test(text);
    return {
      file: rel,
      command: isTs ? `npx tsx ${rel}` : `node ${rel}`,
      isExpress,
    };
  }
  return null;
}

function detectPythonWebAppInDir(dir: string): {
  framework: PreviewFrameworkId;
  label: string;
  command: string;
  entryFile: string;
} | null {
  if (fsSync.existsSync(path.join(dir, "manage.py"))) {
    const manageText = safeReadText(path.join(dir, "manage.py"));
    if (/django/i.test(manageText) || fsSync.existsSync(path.join(dir, "requirements.txt"))) {
      return {
        framework: "python-django",
        label: "Python Django",
        command: "python3 manage.py runserver 127.0.0.1:$PORT --noreload",
        entryFile: "manage.py",
      };
    }
  }

  const pyCandidates = ["app.py", "main.py", "server.py", "wsgi.py", "asgi.py", "api.py"];
  const reqText = safeReadText(path.join(dir, "requirements.txt")).toLowerCase();
  const pyprojectText = safeReadText(path.join(dir, "pyproject.toml")).toLowerCase();
  const depsHint = `${reqText}\n${pyprojectText}`;

  for (const pyFile of pyCandidates) {
    const full = path.join(dir, pyFile);
    if (!fsSync.existsSync(full)) continue;
    const code = safeReadText(full, 24 * 1024);
    const modName = pyFile.replace(/\.py$/i, "");

    if (/FastAPI\s*\(|from\s+fastapi\s+import/i.test(code) || /fastapi/.test(depsHint)) {
      const hasMainListen = /uvicorn\.run|__name__\s*==\s*['"]__main__['"]/.test(code) && /PORT/.test(code);
      return {
        framework: "python-fastapi",
        label: "Python FastAPI",
        command: hasMainListen
          ? `python3 ${pyFile}`
          : `python3 -m uvicorn ${modName}:app --host 127.0.0.1 --port $PORT`,
        entryFile: pyFile,
      };
    }

    if (/Flask\s*\(|from\s+flask\s+import/i.test(code) || /flask/.test(depsHint)) {
      const hasMainListen = /app\.run\s*\(/.test(code) && /PORT/.test(code);
      return {
        framework: "python-flask",
        label: "Python Flask",
        command: hasMainListen
          ? `python3 ${pyFile}`
          : `FLASK_APP=${pyFile} python3 -m flask run --host=127.0.0.1 --port=$PORT`,
        entryFile: pyFile,
      };
    }

    if (/HTTPServer\s*\(|ThreadingHTTPServer\s*\(|TCPServer\s*\(|serve_forever\s*\(|aiohttp\.web|tornado\.ioloop|bottle\.run/i.test(code)) {
      return {
        framework: "python-static",
        label: "Python Web Server",
        command: `python3 ${pyFile}`,
        entryFile: pyFile,
      };
    }
  }

  if (
    fsSync.existsSync(path.join(dir, "index.html")) &&
    (fsSync.existsSync(path.join(dir, "requirements.txt")) ||
      fsSync.existsSync(path.join(dir, "pyproject.toml")) ||
      pyCandidates.some((f) => fsSync.existsSync(path.join(dir, f))))
  ) {
    return {
      framework: "python-static",
      label: "Python Static Server",
      command: "python3 -m http.server $PORT --bind 127.0.0.1",
      entryFile: "index.html",
    };
  }

  return null;
}

function findEntryHtmlInDir(rootDir: string): { entryHtmlPath: string | null; buildOutputDir: string | null } {
  const buildDirs = ["dist", "build", "out"];
  let buildOutputDir: string | null = null;
  for (const b of buildDirs) {
    if (fsSync.existsSync(path.join(rootDir, b, "index.html"))) {
      buildOutputDir = b;
      break;
    }
  }
  const candidates = [
    "index.html",
    "index.htm",
    "dist/index.html",
    "build/index.html",
    "out/index.html",
    "public/index.html",
  ];
  for (const rel of candidates) {
    const abs = path.join(rootDir, rel);
    if (fsSync.existsSync(abs)) {
      return { entryHtmlPath: rel, buildOutputDir };
    }
  }
  return { entryHtmlPath: null, buildOutputDir };
}

function pickStartScript(pkg: PackageJsonShape | null): { scriptName: "dev" | "start" | "preview" | "serve"; cmd: string } | null {
  const scripts = pkg?.scripts;
  if (!scripts) return null;
  for (const key of ["dev", "start", "serve", "preview"] as const) {
    const val = scripts[key];
    if (typeof val === "string" && val.trim()) {
      return { scriptName: key, cmd: val.trim() };
    }
  }
  return null;
}

export async function detectPreviewProjectRuntime(
  rootDir: string,
): Promise<PreviewProjectRuntimeDetection> {
  const detectedFiles: string[] = [];
  const notes: string[] = [];

  // Scan top-level workspace for common config/entry files
  let topEntries: string[] = [];
  try {
    topEntries = fsSync.readdirSync(rootDir);
  } catch {
    topEntries = [];
  }
  for (const name of topEntries) {
    if (
      /^(package\.json|pnpm-lock\.yaml|yarn\.lock|package-lock\.json|bun\.lockb?|tsconfig\.json|vite\.config\..+|next\.config\..+|nuxt\.config\..+|astro\.config\..+|svelte\.config\..+|remix\.config\..+|angular\.json|index\.html?|server\..+|app\..+|requirements\.txt|pyproject\.toml|manage\.py)$/i.test(
        name,
      )
    ) {
      detectedFiles.push(name);
    }
  }

  const { entryHtmlPath, buildOutputDir } = findEntryHtmlInDir(rootDir);

  // Inspect root and candidate subdirs for frontend & backend packages/servers
  let frontendSubdir = ".";
  let frontendPkg: PackageJsonShape | null = null;
  let frontendDet: ReturnType<typeof detectNodeFrameworkInDir> = null;
  let frontendPm: PreviewPackageManager = "none";
  let frontendNodeEntry: ReturnType<typeof findNodeEntryScriptCommand> = null;

  for (const sub of FRONTEND_CANDIDATE_SUBDIRS) {
    const subAbs = sub === "." ? rootDir : path.join(rootDir, sub);
    if (!fsSync.existsSync(subAbs)) continue;
    const pkg = safeReadJson<PackageJsonShape>(path.join(subAbs, "package.json"));
    const det = detectNodeFrameworkInDir(subAbs, pkg);
    const pm = detectPackageManagerInDir(subAbs, rootDir);
    if (pkg && det) {
      // Skip selecting a pure backend package as the frontend if another frontend subdir exists later
      if (sub === "." && det.appKind === "node-server") {
        // Only hold onto root node-server if no dedicated frontend dir exists
        if (!frontendDet) {
          frontendSubdir = sub;
          frontendPkg = pkg;
          frontendDet = det;
          frontendPm = pm;
        }
        continue;
      }
      frontendSubdir = sub;
      frontendPkg = pkg;
      frontendDet = det;
      frontendPm = pm;
      break;
    }
    if (!pkg && sub === ".") {
      frontendNodeEntry = findNodeEntryScriptCommand(subAbs);
      if (frontendNodeEntry) {
        frontendSubdir = ".";
        frontendPm = pm;
      }
    }
  }

  // Detect separate backend/API server directory for full-stack multi-process apps
  let backendSubdir: string | null = null;
  let backendPkg: PackageJsonShape | null = null;
  let backendDet: ReturnType<typeof detectNodeFrameworkInDir> = null;
  let backendPm: PreviewPackageManager = "none";
  let backendPython: ReturnType<typeof detectPythonWebAppInDir> = null;
  let backendNodeEntry: ReturnType<typeof findNodeEntryScriptCommand> = null;

  for (const sub of BACKEND_CANDIDATE_SUBDIRS) {
    const subAbs = path.join(rootDir, sub);
    if (!fsSync.existsSync(subAbs)) continue;
    const pkg = safeReadJson<PackageJsonShape>(path.join(subAbs, "package.json"));
    const det = detectNodeFrameworkInDir(subAbs, pkg);
    const py = detectPythonWebAppInDir(subAbs);
    const nodeEntry = !pkg ? findNodeEntryScriptCommand(subAbs) : null;
    if ((pkg && (det || pickStartScript(pkg))) || py || nodeEntry) {
      backendSubdir = sub;
      backendPkg = pkg;
      backendDet = det;
      backendPm = detectPackageManagerInDir(subAbs, rootDir);
      backendPython = py;
      backendNodeEntry = nodeEntry;
      break;
    }
  }

  // Also check root Python if no Node app at root
  const rootPython = !frontendDet ? detectPythonWebAppInDir(rootDir) : null;

  // Build backend launch plan if separate backend exists
  let backendStartPlan: PreviewProcessLaunchPlan | null = null;
  if (backendSubdir) {
    if (backendPython) {
      backendStartPlan = {
        role: "backend",
        name: "eren-preview-backend",
        cwd: backendSubdir,
        command: backendPython.command,
        framework: backendPython.framework,
        hmrSupported: false,
        readinessTimeoutMs: 12_000,
        probePath: "/api/health",
      };
    } else if (backendPkg) {
      const startSpec = pickStartScript(backendPkg);
      if (startSpec) {
        backendStartPlan = {
          role: "backend",
          name: "eren-preview-backend",
          cwd: backendSubdir,
          command: formatRunScriptCommand(backendPm === "none" ? "npm" : backendPm, startSpec.scriptName),
          framework: backendDet?.framework ?? "node",
          hmrSupported: false,
          readinessTimeoutMs: backendDet?.readinessTimeoutMs ?? 12_000,
          probePath: "/api/health",
        };
      }
    } else if (backendNodeEntry) {
      backendStartPlan = {
        role: "backend",
        name: "eren-preview-backend",
        cwd: backendSubdir,
        command: backendNodeEntry.command,
        framework: backendNodeEntry.isExpress ? "express" : "node",
        hmrSupported: false,
        readinessTimeoutMs: 12_000,
        probePath: "/api/health",
      };
    }
  }

  // Build primary/frontend launch plan
  if (frontendDet) {
    const subAbs = frontendSubdir === "." ? rootDir : path.join(rootDir, frontendSubdir);
    const scriptSpec = pickStartScript(frontendPkg);
    const depCheck = checkNodeModulesMissing(subAbs, rootDir, frontendPkg);
    const effectivePm = frontendPm === "none" ? "npm" : frontendPm;

    const rootDeps = {
      ...(frontendPkg?.dependencies ?? {}),
      ...(frontendPkg?.devDependencies ?? {}),
    };

    let command = "";
    if (scriptSpec) {
      command = formatRunScriptCommand(effectivePm, scriptSpec.scriptName);
    } else if (frontendDet.framework === "next") {
      command = "npx next dev";
    } else if (frontendDet.framework === "nuxt") {
      command = "npx nuxi dev";
    } else if (frontendDet.framework === "angular") {
      command = "npx ng serve";
    } else if (frontendDet.framework === "astro") {
      command = "npx astro dev";
    } else if (
      (frontendDet.framework === "sveltekit" || frontendDet.framework.includes("vite")) &&
      ("vite" in rootDeps || "@sveltejs/kit" in rootDeps || Boolean(frontendDet.configFile))
    ) {
      command = "npx vite";
    } else if (frontendNodeEntry) {
      command = frontendNodeEntry.command;
    }

    // Detect single-package full-stack: e.g. React/Vite + Express or concurrently in root package.json
    const isSinglePackageFullStack =
      Boolean(backendStartPlan) ||
      (("express" in rootDeps || "fastify" in rootDeps || "hono" in rootDeps) &&
        ("vite" in rootDeps || "react" in rootDeps || "next" in rootDeps || "vue" in rootDeps));

    const startPlan: PreviewProcessLaunchPlan | null = command
      ? {
          role: backendStartPlan
            ? "frontend"
            : isSinglePackageFullStack
              ? "fullstack"
              : frontendDet.appKind === "node-server"
                ? "backend"
                : "frontend",
          name: "eren-preview-dev",
          cwd: frontendSubdir,
          command,
          framework: frontendDet.framework,
          hmrSupported: frontendDet.hmrSupported,
          readinessTimeoutMs: frontendDet.readinessTimeoutMs,
          probePath: "/",
        }
      : null;

    if (frontendSubdir !== ".") {
      notes.push(`Detected frontend application inside subdirectory '${frontendSubdir}/'.`);
    }
    if (backendStartPlan) {
      notes.push(`Detected full-stack backend server inside '${backendSubdir}/' (multi-process /api proxy active).`);
    }

    return {
      framework: frontendDet.framework,
      frameworkLabel: isSinglePackageFullStack && backendStartPlan
        ? `${frontendDet.label} + ${backendDet?.label ?? backendPython?.label ?? "Backend"}`
        : frontendDet.label,
      appKind: isSinglePackageFullStack ? "fullstack" : frontendDet.appKind,
      packageManager: frontendPm,
      rootSubdir: frontendSubdir,
      backendSubdir,
      isFullStack: isSinglePackageFullStack,
      hmrSupported: frontendDet.hmrSupported,
      hasPackageJson: Boolean(frontendPkg),
      hasBuildOutput: Boolean(buildOutputDir),
      buildOutputDir,
      entryHtmlPath,
      missingDependencies: depCheck.missing,
      missingDependencyReason: depCheck.reason,
      installCommand: formatInstallCommand(effectivePm, frontendSubdir),
      canStartServer: Boolean(startPlan),
      startPlan,
      backendStartPlan,
      detectedFiles,
      notes,
    };
  }

  if (frontendNodeEntry) {
    return {
      framework: frontendNodeEntry.isExpress ? "express" : "node",
      frameworkLabel: frontendNodeEntry.isExpress ? "Node.js + Express" : "Node.js Server",
      appKind: "node-server",
      packageManager: frontendPm === "none" ? "npm" : frontendPm,
      rootSubdir: ".",
      backendSubdir: null,
      isFullStack: Boolean(entryHtmlPath),
      hmrSupported: false,
      hasPackageJson: fsSync.existsSync(path.join(rootDir, "package.json")),
      hasBuildOutput: Boolean(buildOutputDir),
      buildOutputDir,
      entryHtmlPath,
      missingDependencies: false,
      missingDependencyReason: null,
      installCommand: null,
      canStartServer: true,
      startPlan: {
        role: "backend",
        name: "eren-preview-dev",
        cwd: ".",
        command: frontendNodeEntry.command,
        framework: frontendNodeEntry.isExpress ? "express" : "node",
        hmrSupported: false,
        readinessTimeoutMs: 12_000,
        probePath: "/",
      },
      backendStartPlan: null,
      detectedFiles,
      notes: [`Detected standalone Node server entry '${frontendNodeEntry.file}'.`],
    };
  }

  if (rootPython) {
    const hasRequirements = fsSync.existsSync(path.join(rootDir, "requirements.txt"));
    return {
      framework: rootPython.framework,
      frameworkLabel: rootPython.label,
      appKind: "python-server",
      packageManager: "pip",
      rootSubdir: ".",
      backendSubdir: null,
      isFullStack: Boolean(entryHtmlPath),
      hmrSupported: false,
      hasPackageJson: false,
      hasBuildOutput: Boolean(buildOutputDir),
      buildOutputDir,
      entryHtmlPath,
      missingDependencies: false,
      missingDependencyReason: null,
      installCommand: hasRequirements ? "pip install -r requirements.txt" : null,
      canStartServer: true,
      startPlan: {
        role: "backend",
        name: "eren-preview-dev",
        cwd: ".",
        command: rootPython.command,
        framework: rootPython.framework,
        hmrSupported: false,
        readinessTimeoutMs: 12_000,
        probePath: "/",
      },
      backendStartPlan: null,
      detectedFiles,
      notes: [`Detected Python web entrypoint '${rootPython.entryFile}'.`],
    };
  }

  // Static HTML / CSS / Vanilla JS project
  if (entryHtmlPath) {
    const htmlDir = path.dirname(entryHtmlPath);
    const rootSub = htmlDir === "." ? "." : htmlDir;
    return {
      framework: "static-html",
      frameworkLabel: "Static HTML / JS / CSS",
      appKind: "static",
      packageManager: detectPackageManagerInDir(rootDir, rootDir),
      rootSubdir: rootSub,
      backendSubdir: backendSubdir,
      isFullStack: Boolean(backendStartPlan),
      hmrSupported: false,
      hasPackageJson: fsSync.existsSync(path.join(rootDir, "package.json")),
      hasBuildOutput: Boolean(buildOutputDir),
      buildOutputDir,
      entryHtmlPath,
      missingDependencies: false,
      missingDependencyReason: null,
      installCommand: null,
      canStartServer: Boolean(backendStartPlan),
      startPlan: backendStartPlan,
      backendStartPlan: null,
      detectedFiles,
      notes: [`Serving static entry '${entryHtmlPath}'.`],
    };
  }

  // Check if any package.json exists even with unrecognized script
  const fallbackPkg = safeReadJson<PackageJsonShape>(path.join(rootDir, "package.json"));
  if (fallbackPkg) {
    const pm = detectPackageManagerInDir(rootDir, rootDir);
    const scriptSpec = pickStartScript(fallbackPkg);
    const depCheck = checkNodeModulesMissing(rootDir, rootDir, fallbackPkg);
    return {
      framework: "node",
      frameworkLabel: "Node.js Project",
      appKind: "node-server",
      packageManager: pm,
      rootSubdir: ".",
      backendSubdir: null,
      isFullStack: false,
      hmrSupported: false,
      hasPackageJson: true,
      hasBuildOutput: Boolean(buildOutputDir),
      buildOutputDir,
      entryHtmlPath: null,
      missingDependencies: depCheck.missing,
      missingDependencyReason: depCheck.reason,
      installCommand: formatInstallCommand(pm === "none" ? "npm" : pm, "."),
      canStartServer: Boolean(scriptSpec),
      startPlan: scriptSpec
        ? {
            role: "fullstack",
            name: "eren-preview-dev",
            cwd: ".",
            command: formatRunScriptCommand(pm === "none" ? "npm" : pm, scriptSpec.scriptName),
            framework: "node",
            hmrSupported: false,
            readinessTimeoutMs: 15_000,
            probePath: "/",
          }
        : null,
      backendStartPlan: null,
      detectedFiles,
      notes,
    };
  }

  // Fallback check: list subdirectories if any HTML exists anywhere shallowly
  await fs.stat(rootDir).catch(() => null);
  return {
    framework: "unknown",
    frameworkLabel: "Unconfigured Workspace",
    appKind: "static",
    packageManager: "none",
    rootSubdir: ".",
    backendSubdir: null,
    isFullStack: false,
    hmrSupported: false,
    hasPackageJson: false,
    hasBuildOutput: false,
    buildOutputDir: null,
    entryHtmlPath: null,
    missingDependencies: false,
    missingDependencyReason: null,
    installCommand: null,
    canStartServer: false,
    startPlan: null,
    backendStartPlan: null,
    detectedFiles,
    notes: ["No runnable web entrypoint or package.json detected yet."],
  };
}
