import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type CommandCategoryId = "A" | "B" | "C" | "D" | "E" | "F" | "G" | "H" | "I" | "J";

export type CommandCategorySlug =
  | "filesystem"
  | "search_text"
  | "git_github"
  | "package_managers"
  | "testing_lint_build"
  | "processes_servers"
  | "networking"
  | "databases"
  | "docker_cloud_devops"
  | "system_utilities";

export const CATEGORY_SLUG_TO_ID: Record<CommandCategorySlug, CommandCategoryId> = {
  filesystem: "A",
  search_text: "B",
  git_github: "C",
  package_managers: "D",
  testing_lint_build: "E",
  processes_servers: "F",
  networking: "G",
  databases: "H",
  docker_cloud_devops: "I",
  system_utilities: "J",
};

export interface Discover107CommandsOptions {
  workspacePath?: string;
  category?: CommandCategoryId | CommandCategorySlug;
  onlyAvailable?: boolean;
}

export type CommandSecurityTier =
  | "safe"
  | "confirm"
  | "network_dependent"
  | "restricted_in_sandbox";

export interface CommandSpecDefinition {
  id: string;
  category: CommandCategoryId;
  categoryLabel: string;
  binary: string;
  kind: "binary" | "builtin" | "subcommand";
  npmFallbackPkg?: string;
  supportedOS: string[];
  permissionsRequired: string;
  dependencies: string[];
  argPatterns: string[];
  cwdBehavior: string;
  exitCodeBehavior: string;
  securityTier: CommandSecurityTier;
  sandboxNotes: string;
  fallbackAlternatives: string[];
  installMethod?: {
    manager: "npm" | "apt" | "pip" | "cargo" | "go" | "external";
    command: string;
    sandboxPermitted: boolean;
    requiresConfirmation: boolean;
    note: string;
  };
}

export interface DiscoveredCommandCapability extends CommandSpecDefinition {
  available: boolean;
  executablePath: string | null;
  availabilitySource: "system_path" | "workspace_bin" | "bash_builtin" | "unavailable";
  timeoutAndCancelSupport: string;
  streamingSupport: string;
  unavailableReason?: string;
}

export interface RuntimeEnvironmentReport {
  platform: NodeJS.Platform;
  arch: string;
  osRelease: string;
  isLinux: boolean;
  isMacOS: boolean;
  isWindows: boolean;
  isReplit: boolean;
  containerType: "gvisor" | "docker" | "kubernetes" | "podman" | "none";
  isGvisorSandbox: boolean;
  isContainer: boolean;
  systemdPid1: boolean;
  nodeVersion: string;
  pythonVersion: string | null;
  shellBinary: string;
  sandboxedExecution: boolean;
  gitAvailable: boolean;
  ghAvailable: boolean;
  dockerDaemonAvailable: boolean;
  packageManagersAvailable: string[];
  databasesAvailable: string[];
  cloudClisAvailable: string[];
  totalCatalogCommands: number;
  availableCommandsCount: number;
  unavailableCommandsCount: number;
  checkedAt: string;
}

export interface CategoryAvailabilitySummary {
  category: CommandCategoryId;
  label: string;
  total: number;
  available: number;
  unavailable: number;
}

export interface DependencyInstallPlan {
  requested: string;
  available: boolean;
  executablePath: string | null;
  canInstallInWorkspace: boolean;
  requiresConfirmation: boolean;
  installMethod: "npm" | "apt" | "pip" | "cargo" | "go" | "external" | "already_installed" | "unsupported";
  suggestedInstallCommand: string | null;
  alternatives: string[];
  verificationCommand: string;
  workflowSteps: string[];
  explanation: string;
}

export interface InstalledDependencyVerification {
  command: string;
  executablePath: string | null;
  verified: boolean;
  versionOutput?: string;
  error?: string;
}

const CATEGORY_LABELS: Record<CommandCategoryId, string> = {
  A: "Filesystem",
  B: "Search and text processing",
  C: "Git and GitHub",
  D: "Package managers",
  E: "Testing, linting and builds",
  F: "Processes and servers",
  G: "Networking",
  H: "Databases",
  I: "Docker, cloud and DevOps",
  J: "System utilities",
};

const SYSTEM_SEARCH_DIRS = [
  "/usr/local/sbin",
  "/usr/local/bin",
  "/usr/sbin",
  "/usr/bin",
  "/sbin",
  "/bin",
  "/opt/homebrew/bin",
  "/opt/homebrew/sbin",
  ...(process.env.HOME
    ? [
        path.join(process.env.HOME, ".local", "bin"),
        path.join(process.env.HOME, ".cargo", "bin"),
        path.join(process.env.HOME, "go", "bin"),
      ]
    : []),
];

function findExecutableInDirs(binName: string, dirs: string[]): string | null {
  const extensions =
    process.platform === "win32" && !path.extname(binName)
      ? ["", ".exe", ".cmd", ".bat"]
      : [""];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const ext of extensions) {
      const candidate = path.join(dir, `${binName}${ext}`);
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) continue;
        if (process.platform === "win32" || (stat.mode & 0o111) !== 0) {
          return candidate;
        }
      } catch {
        // ignore missing/unreadable candidate
      }
    }
  }
  return null;
}

function spec(
  id: string,
  category: CommandCategoryId,
  binary: string,
  opts?: Partial<CommandSpecDefinition>,
): CommandSpecDefinition {
  return {
    id,
    category,
    categoryLabel: CATEGORY_LABELS[category],
    binary,
    kind: opts?.kind ?? (id.includes(" ") ? "subcommand" : "binary"),
    ...(opts?.npmFallbackPkg ? { npmFallbackPkg: opts.npmFallbackPkg } : {}),
    supportedOS: opts?.supportedOS ?? ["linux", "darwin"],
    permissionsRequired: opts?.permissionsRequired ?? "workspace read/write inside OS jail",
    dependencies: opts?.dependencies ?? (opts?.kind === "builtin" ? ["/bin/bash"] : [binary]),
    argPatterns: opts?.argPatterns ?? [`${id} [options] [args]`],
    cwdBehavior: opts?.cwdBehavior ?? "Resolves relative paths against persistent session /workspace cwd.",
    exitCodeBehavior: opts?.exitCodeBehavior ?? "0 on success; non-zero on error.",
    securityTier: opts?.securityTier ?? "safe",
    sandboxNotes:
      opts?.sandboxNotes ?? "Executes inside OS jail confined to /workspace, /tmp, and project DB.",
    fallbackAlternatives: opts?.fallbackAlternatives ?? [],
    ...(opts?.installMethod ? { installMethod: opts.installMethod } : {}),
  };
}

export const COMMAND_107_CATALOG: readonly CommandSpecDefinition[] = [
  // A. Filesystem (17)
  spec("ls", "A", "ls", { argPatterns: ["ls", "ls -la [path]"] }),
  spec("cd", "A", "cd", {
    kind: "builtin",
    argPatterns: ["cd <dir>", "cd .."],
    cwdBehavior: "Persists session cwd inside /workspace across consecutive run_command calls via EXIT trap; escaping /workspace resets cwd to /workspace.",
  }),
  spec("pwd", "A", "pwd", { kind: "builtin", argPatterns: ["pwd", "pwd -P"] }),
  spec("cat", "A", "cat", { argPatterns: ["cat <file>", "cat <<'EOF' > <file>"] }),
  spec("head", "A", "head", { argPatterns: ["head -n <N> <file>"] }),
  spec("tail", "A", "tail", { argPatterns: ["tail -n <N> <file>"] }),
  spec("cp", "A", "cp", { argPatterns: ["cp <src> <dst>", "cp -r <dir> <dst>"] }),
  spec("mv", "A", "mv", { argPatterns: ["mv <src> <dst>"] }),
  spec("rm", "A", "rm", {
    argPatterns: ["rm <file>", "rm -rf <subdir>"],
    securityTier: "confirm",
    sandboxNotes: "rm -rf /, ., ./, *, .. are hard-denied; recursive rm -rf on workspace paths may prompt approval.",
  }),
  spec("mkdir", "A", "mkdir", { argPatterns: ["mkdir -p <dir>"] }),
  spec("touch", "A", "touch", { argPatterns: ["touch <file>"] }),
  spec("tree", "A", "tree", {
    fallbackAlternatives: ["find . -maxdepth 3", "list_files tool"],
    installMethod: {
      manager: "apt",
      command: "apt-get install -y tree",
      sandboxPermitted: false,
      requiresConfirmation: true,
      note: "System apt install requires root privileges outside OS jail.",
    },
  }),
  spec("chmod", "A", "chmod", {
    argPatterns: ["chmod +x <script>", "chmod 0644 <file>"],
    securityTier: "confirm",
    sandboxNotes: "Works on workspace files; chmod -R 777 triggers confirmation gate.",
  }),
  spec("ln", "A", "ln", {
    argPatterns: ["ln -s <target> <link>"],
    sandboxNotes: "Symlinks created in /workspace cannot bypass jail mounts; workspace readers reject escaping symlinks.",
  }),
  spec("du", "A", "du", { argPatterns: ["du -sh [path]"] }),
  spec("df", "A", "df", { argPatterns: ["df -h"] }),
  spec("stat", "A", "stat", { argPatterns: ["stat <path>"] }),

  // B. Search and text processing (14)
  spec("grep", "B", "grep", {
    argPatterns: ["grep -rn <pattern> <path>"],
    exitCodeBehavior: "0 when matches found; 1 when zero matches (classified as no_matches, not crash); >=2 on error.",
  }),
  spec("rg", "B", "rg", {
    argPatterns: ["rg <pattern> [path]"],
    exitCodeBehavior: "0 when matches found; 1 when no matches; >=2 on error.",
    fallbackAlternatives: ["grep -rn", "search_files tool"],
    installMethod: {
      manager: "apt",
      command: "apt-get install -y ripgrep",
      sandboxPermitted: false,
      requiresConfirmation: true,
      note: "Not installed on base host image; use grep -rn or search_files.",
    },
  }),
  spec("find", "B", "find", { argPatterns: ["find . -name '*.ts' -type f"] }),
  spec("fd", "B", "fd", {
    fallbackAlternatives: ["find . -name", "list_files tool"],
    installMethod: {
      manager: "apt",
      command: "apt-get install -y fd-find",
      sandboxPermitted: false,
      requiresConfirmation: true,
      note: "Not installed on base host image; use find or list_files.",
    },
  }),
  spec("sed", "B", "sed", { argPatterns: ["sed -n '1,20p' <file>", "sed -i 's/a/b/g' <file>"] }),
  spec("awk", "B", "awk", { argPatterns: ["awk '{print $1}' <file>"] }),
  spec("sort", "B", "sort", { argPatterns: ["sort -u <file>"] }),
  spec("uniq", "B", "uniq", { argPatterns: ["sort <file> | uniq -c"] }),
  spec("wc", "B", "wc", { argPatterns: ["wc -l <file>"] }),
  spec("diff", "B", "diff", {
    argPatterns: ["diff -u <a> <b>"],
    exitCodeBehavior: "0 identical; 1 differences found (normal diff_found); 2 trouble.",
  }),
  spec("xargs", "B", "xargs", { argPatterns: ["find . -type f | xargs wc -l"] }),
  spec("cut", "B", "cut", { argPatterns: ["cut -d',' -f1 <file>"] }),
  spec("tr", "B", "tr", { argPatterns: ["tr 'a-z' 'A-Z'"] }),
  spec("jq", "B", "jq", {
    argPatterns: ["jq '.key' <file>"],
    fallbackAlternatives: [
      "node -e \"console.log(JSON.parse(require('fs').readFileSync(0,'utf8')))\"",
      "python3 -m json.tool",
    ],
    installMethod: {
      manager: "apt",
      command: "apt-get install -y jq",
      sandboxPermitted: false,
      requiresConfirmation: true,
      note: "Not installed on base host image; use Node or python3 -m json.tool.",
    },
  }),

  // C. Git and GitHub (15)
  spec("git status", "C", "git", { argPatterns: ["git status", "git status --short"] }),
  spec("git diff", "C", "git", { argPatterns: ["git diff", "git diff --stat"] }),
  spec("git add", "C", "git", { argPatterns: ["git add <file>", "git add -A"] }),
  spec("git commit", "C", "git", { argPatterns: ["git commit -m \"msg\""] }),
  spec("git push", "C", "git", {
    argPatterns: ["git push [remote] [branch]"],
    securityTier: "network_dependent",
    sandboxNotes: "git push --force / -f / --force-with-lease / +ref is blocked by security policy; standard push requires configured remote & auth.",
  }),
  spec("git pull", "C", "git", { argPatterns: ["git pull [remote] [branch]"], securityTier: "network_dependent" }),
  spec("git clone", "C", "git", { argPatterns: ["git clone <url> [dir]"], securityTier: "network_dependent" }),
  spec("git branch", "C", "git", { argPatterns: ["git branch", "git branch <name>"] }),
  spec("git checkout", "C", "git", { argPatterns: ["git checkout <branch>", "git checkout -b <branch>"] }),
  spec("git merge", "C", "git", { argPatterns: ["git merge <branch>"] }),
  spec("git rebase", "C", "git", { argPatterns: ["git rebase <branch>"] }),
  spec("git stash", "C", "git", { argPatterns: ["git stash", "git stash pop"] }),
  spec("git log", "C", "git", { argPatterns: ["git log --oneline -n 10"] }),
  spec("git reset", "C", "git", {
    argPatterns: ["git reset [HEAD <file>]", "git reset --soft HEAD~1"],
    securityTier: "confirm",
    sandboxNotes: "git reset --hard is blocked by terminal deny policy; soft/mixed reset is allowed.",
  }),
  spec("gh pr create", "C", "gh", {
    argPatterns: ["gh pr create --title \"...\" --body \"...\""],
    securityTier: "network_dependent",
    fallbackAlternatives: ["git push + GitHub REST API via curl or GitHub integration"],
    installMethod: {
      manager: "external",
      command: "Install GitHub CLI (gh)",
      sandboxPermitted: false,
      requiresConfirmation: true,
      note: "gh CLI is not installed on host.",
    },
  }),

  // D. Package managers (10)
  spec("npm install", "D", "npm", {
    argPatterns: ["npm install <pkg>", "npm install --no-audit --no-fund"],
    securityTier: "network_dependent",
  }),
  spec("npm run", "D", "npm", { argPatterns: ["npm run <script>"] }),
  spec("npx", "D", "npx", {
    argPatterns: ["npx --yes <bin> [args]"],
    sandboxNotes: "Parser automatically injects --yes unless -y/--yes/--no is present.",
  }),
  spec("yarn", "D", "yarn", { argPatterns: ["yarn --version", "yarn install", "yarn run <script>"] }),
  spec("pnpm", "D", "pnpm", { argPatterns: ["pnpm --version", "pnpm install", "pnpm run <script>"] }),
  spec("pip install", "D", "pip", {
    argPatterns: ["pip install <pkg>", "python3 -m pip install <pkg>"],
    securityTier: "network_dependent",
    fallbackAlternatives: ["npm install <js-pkg>", "python3 -m venv .venv"],
    installMethod: {
      manager: "apt",
      command: "apt-get install -y python3-pip",
      sandboxPermitted: false,
      requiresConfirmation: true,
      note: "pip/python3-pip not installed on host; check python3 -m pip.",
    },
  }),
  spec("poetry", "D", "poetry", {
    fallbackAlternatives: ["python3 -m venv"],
    installMethod: {
      manager: "pip",
      command: "pip install poetry",
      sandboxPermitted: false,
      requiresConfirmation: true,
      note: "Requires pip/poetry installation outside OS jail.",
    },
  }),
  spec("cargo build", "D", "cargo", {
    fallbackAlternatives: ["node", "gcc/make"],
    installMethod: {
      manager: "external",
      command: "Install Rust toolchain (rustup)",
      sandboxPermitted: false,
      requiresConfirmation: true,
      note: "Rust/cargo toolchain is not installed on host.",
    },
  }),
  spec("go build", "D", "go", {
    fallbackAlternatives: ["node", "make"],
    installMethod: {
      manager: "external",
      command: "Install Go toolchain",
      sandboxPermitted: false,
      requiresConfirmation: true,
      note: "Go compiler toolchain is not installed on host.",
    },
  }),
  spec("apt install", "D", "apt", {
    argPatterns: ["apt install -y <pkg>", "apt --version"],
    securityTier: "restricted_in_sandbox",
    permissionsRequired: "root privileges (blocked inside setpriv --no-new-privs OS jail)",
    sandboxNotes: "apt binary exists at /usr/bin/apt, but mutating system packages fails inside no-new-privs unprivileged OS jail.",
  }),

  // E. Testing, linting and builds (8)
  spec("pytest", "E", "pytest", {
    fallbackAlternatives: ["python3 -m unittest"],
    npmFallbackPkg: undefined,
    installMethod: {
      manager: "pip",
      command: "pip install pytest",
      sandboxPermitted: false,
      requiresConfirmation: true,
      note: "Use python3 -m unittest built-in to Python stdlib when pytest is unavailable.",
    },
  }),
  spec("jest", "E", "jest", {
    npmFallbackPkg: "jest",
    fallbackAlternatives: ["node --test"],
    installMethod: {
      manager: "npm",
      command: "npm install -D jest",
      sandboxPermitted: true,
      requiresConfirmation: false,
      note: "Install into workspace node_modules/.bin via npm install -D jest.",
    },
  }),
  spec("vitest", "E", "vitest", {
    npmFallbackPkg: "vitest",
    fallbackAlternatives: ["node --test"],
    installMethod: {
      manager: "npm",
      command: "npm install -D vitest",
      sandboxPermitted: true,
      requiresConfirmation: false,
      note: "Install into workspace node_modules/.bin via npm install -D vitest.",
    },
  }),
  spec("eslint", "E", "eslint", {
    npmFallbackPkg: "eslint",
    fallbackAlternatives: ["npx --yes tsc --noEmit"],
    installMethod: {
      manager: "npm",
      command: "npm install -D eslint",
      sandboxPermitted: true,
      requiresConfirmation: false,
      note: "Install into workspace node_modules/.bin via npm install -D eslint.",
    },
  }),
  spec("prettier", "E", "prettier", {
    npmFallbackPkg: "prettier",
    installMethod: {
      manager: "npm",
      command: "npm install -D prettier",
      sandboxPermitted: true,
      requiresConfirmation: false,
      note: "Available if installed in workspace node_modules/.bin or via npx --yes prettier.",
    },
  }),
  spec("tsc", "E", "tsc", {
    npmFallbackPkg: "typescript",
    installMethod: {
      manager: "npm",
      command: "npm install -D typescript",
      sandboxPermitted: true,
      requiresConfirmation: false,
      note: "Available via workspace node_modules/.bin/tsc or npx --yes -p typescript tsc.",
    },
  }),
  spec("ruff", "E", "ruff", {
    fallbackAlternatives: ["python3 -m py_compile"],
    installMethod: {
      manager: "pip",
      command: "pip install ruff",
      sandboxPermitted: false,
      requiresConfirmation: true,
      note: "Not installed on host; python3 -m py_compile validates Python syntax.",
    },
  }),
  spec("make", "E", "make", { argPatterns: ["make", "make <target>"] }),

  // F. Processes and servers (10)
  spec("ps", "F", "ps", { argPatterns: ["ps aux", "ps -ef"] }),
  spec("kill", "F", "kill", { kind: "builtin", argPatterns: ["kill -TERM <pid>", "kill -0 <pid>"] }),
  spec("top", "F", "top", { argPatterns: ["top -b -n 1"] }),
  spec("lsof", "F", "lsof", {
    fallbackAlternatives: ["ss -tulpn", "ps aux"],
    installMethod: {
      manager: "apt",
      command: "apt-get install -y lsof",
      sandboxPermitted: false,
      requiresConfirmation: true,
      note: "lsof not installed; use ps or ss/netstat if present.",
    },
  }),
  spec("nohup", "F", "nohup", {
    sandboxNotes: "In single-shot run_command PID jail, nohup background jobs terminate when the container init exits; use start_process for durable daemons.",
    fallbackAlternatives: ["start_process tool"],
  }),
  spec("bg", "F", "bg", {
    kind: "builtin",
    sandboxNotes: "Interactive shell job control; PID namespace exits when run_command finishes — use start_process for durable background tasks.",
    fallbackAlternatives: ["start_process tool"],
  }),
  spec("tail -f", "F", "tail", {
    argPatterns: ["tail -n 50 <file>", "timeout 1 tail -f <file>"],
    sandboxNotes: "Streaming tail -f runs until timeout_ms or abort; use start_process + read_process_logs or timeout N tail -f.",
  }),
  spec("systemctl", "F", "systemctl", {
    securityTier: "restricted_in_sandbox",
    permissionsRequired: "systemd PID 1 daemon (absent in container/jail)",
    fallbackAlternatives: ["start_process", "ps"],
  }),
  spec("pm2", "F", "pm2", {
    npmFallbackPkg: "pm2",
    fallbackAlternatives: ["start_process", "stop_process", "read_process_logs"],
    installMethod: {
      manager: "npm",
      command: "npm install -D pm2",
      sandboxPermitted: true,
      requiresConfirmation: false,
      note: "Eren's built-in start_process/stop_process supervises processes cleanly without pm2.",
    },
  }),
  spec("env", "F", "env", {
    argPatterns: ["env", "env -0"],
    sandboxNotes: "Returns scrubbed sandbox env plus project-scoped non-secret env vars; secrets are redacted from logs/output.",
  }),

  // G. Networking (8)
  spec("curl", "G", "curl", {
    argPatterns: ["curl -sS -m 10 <url>"],
    securityTier: "network_dependent",
    sandboxNotes: "curl | sh/bash is strictly blocked; HTTP requests work for reachable endpoints.",
  }),
  spec("wget", "G", "wget", {
    argPatterns: ["wget -qO- <url>"],
    securityTier: "network_dependent",
    sandboxNotes: "wget | sh/bash is strictly blocked.",
  }),
  spec("ping", "G", "ping", {
    argPatterns: ["ping -c 1 127.0.0.1"],
    securityTier: "restricted_in_sandbox",
    sandboxNotes: "setpriv --inh-caps=-all drops CAP_NET_RAW inside OS jail, so ICMP raw-socket ping may fail with permission denied unless unprivileged ping_group_range permits it.",
    fallbackAlternatives: ["curl -I", "node tcp probe"],
  }),
  spec("nc", "G", "nc", {
    fallbackAlternatives: ["node -e \"net.connect(...)\"", "curl"],
    installMethod: {
      manager: "apt",
      command: "apt-get install -y netcat-openbsd",
      sandboxPermitted: false,
      requiresConfirmation: true,
      note: "nc/netcat not installed on host; Node.js net module works for TCP probes.",
    },
  }),
  spec("ssh", "G", "ssh", {
    securityTier: "network_dependent",
    installMethod: {
      manager: "apt",
      command: "apt-get install -y openssh-client",
      sandboxPermitted: false,
      requiresConfirmation: true,
      note: "openssh-client not installed and .ssh keys are blocked inside Eren workspace sandbox.",
    },
  }),
  spec("scp", "G", "scp", {
    securityTier: "network_dependent",
    installMethod: {
      manager: "apt",
      command: "apt-get install -y openssh-client",
      sandboxPermitted: false,
      requiresConfirmation: true,
      note: "openssh-client not installed.",
    },
  }),
  spec("rsync", "G", "rsync", {
    fallbackAlternatives: ["cp -a"],
    installMethod: {
      manager: "apt",
      command: "apt-get install -y rsync",
      sandboxPermitted: false,
      requiresConfirmation: true,
      note: "rsync not installed on host; use cp -r / cp -a inside workspace.",
    },
  }),
  spec("dig", "G", "dig", {
    fallbackAlternatives: ["node -e \"require('dns').promises.resolve4(...)\""],
    installMethod: {
      manager: "apt",
      command: "apt-get install -y dnsutils",
      sandboxPermitted: false,
      requiresConfirmation: true,
      note: "dig not installed on host; Node dns.promises.resolve works natively.",
    },
  }),

  // H. Databases (6)
  spec("psql", "H", "psql", {
    fallbackAlternatives: ["db_execute tool", "node pg client"],
    installMethod: {
      manager: "apt",
      command: "apt-get install -y postgresql-client",
      sandboxPermitted: false,
      requiresConfirmation: true,
      note: "psql CLI not installed on host; use db_execute/db_inspect for workspace SQLite DB or pg library in Node.",
    },
  }),
  spec("sqlite3", "H", "sqlite3", {
    fallbackAlternatives: [
      "db_execute tool",
      "db_inspect tool",
      "node -e \"const {DatabaseSync}=require('node:sqlite')...\"",
      "python3 -c \"import sqlite3...\"",
    ],
    installMethod: {
      manager: "apt",
      command: "apt-get install -y sqlite3",
      sandboxPermitted: false,
      requiresConfirmation: true,
      note: "sqlite3 CLI binary is not installed on host, but Node's built-in node:sqlite and Python's sqlite3 module are available inside the jail.",
    },
  }),
  spec("mysql", "H", "mysql", {
    fallbackAlternatives: ["db_execute tool"],
    installMethod: {
      manager: "apt",
      command: "apt-get install -y default-mysql-client",
      sandboxPermitted: false,
      requiresConfirmation: true,
      note: "mysql CLI is not installed on host.",
    },
  }),
  spec("redis-cli", "H", "redis-cli", {
    installMethod: {
      manager: "apt",
      command: "apt-get install -y redis-tools",
      sandboxPermitted: false,
      requiresConfirmation: true,
      note: "redis-cli is not installed on host.",
    },
  }),
  spec("prisma migrate", "H", "prisma", {
    npmFallbackPkg: "prisma",
    securityTier: "confirm",
    fallbackAlternatives: ["npx --yes prisma migrate", "db_execute tool"],
    installMethod: {
      manager: "npm",
      command: "npm install -D prisma",
      sandboxPermitted: true,
      requiresConfirmation: false,
      note: "Requires prisma installed in workspace dependencies.",
    },
  }),
  spec("alembic", "H", "alembic", {
    installMethod: {
      manager: "pip",
      command: "pip install alembic",
      sandboxPermitted: false,
      requiresConfirmation: true,
      note: "alembic is not installed on host.",
    },
  }),

  // I. Docker, cloud and DevOps (10)
  spec("docker build", "I", "docker", {
    securityTier: "restricted_in_sandbox",
    permissionsRequired: "Docker daemon socket / container runtime",
    installMethod: {
      manager: "external",
      command: "Docker daemon unavailable in container sandbox",
      sandboxPermitted: false,
      requiresConfirmation: true,
      note: "Docker CLI and daemon are unavailable in this runtime environment.",
    },
  }),
  spec("docker run", "I", "docker", { securityTier: "restricted_in_sandbox" }),
  spec("docker compose up", "I", "docker", { securityTier: "restricted_in_sandbox" }),
  spec("docker ps", "I", "docker", { securityTier: "restricted_in_sandbox" }),
  spec("docker logs", "I", "docker", { securityTier: "restricted_in_sandbox" }),
  spec("kubectl get", "I", "kubectl", { securityTier: "network_dependent" }),
  spec("kubectl apply", "I", "kubectl", { securityTier: "confirm" }),
  spec("terraform plan", "I", "terraform", { securityTier: "network_dependent" }),
  spec("vercel", "I", "vercel", { npmFallbackPkg: "vercel", securityTier: "confirm" }),
  spec("aws", "I", "aws", { securityTier: "network_dependent" }),

  // J. System utilities (9)
  spec("which", "J", "which", { argPatterns: ["which <bin>"] }),
  spec("whoami", "J", "whoami", { argPatterns: ["whoami"] }),
  spec("uname", "J", "uname", { argPatterns: ["uname -a"] }),
  spec("export", "J", "export", {
    kind: "builtin",
    argPatterns: ["export KEY=VALUE"],
    cwdBehavior: "Exported non-protected env vars persist across consecutive run_command turns within the same session.",
  }),
  spec("source", "J", "source", { kind: "builtin", argPatterns: ["source <script.sh>"] }),
  spec("date", "J", "date", { argPatterns: ["date -u +%Y-%m-%dT%H:%M:%SZ"] }),
  spec("tar", "J", "tar", { argPatterns: ["tar -czf archive.tar.gz <dir>", "tar -xzf archive.tar.gz"] }),
  spec("unzip", "J", "unzip", { argPatterns: ["unzip -o archive.zip -d out"] }),
  spec("zip", "J", "zip", {
    fallbackAlternatives: ["tar -czf", "python3 -m zipfile -c out.zip <files>"],
    installMethod: {
      manager: "apt",
      command: "apt-get install -y zip",
      sandboxPermitted: false,
      requiresConfirmation: true,
      note: "zip binary is not installed on host; python3 -m zipfile or tar -czf work out of the box.",
    },
  }),
];

function getNodeAndPythonInfo(): { nodeVersion: string; pythonVersion: string | null } {
  let pythonVersion: string | null = null;
  try {
    pythonVersion = execFileSync("python3", ["--version"], {
      encoding: "utf8",
      timeout: 1500,
    }).trim();
  } catch {
    pythonVersion = null;
  }
  return { nodeVersion: process.version, pythonVersion };
}

function getWorkspaceLocalBinDirs(workspacePath?: string): string[] {
  const dirs: string[] = [];
  if (workspacePath && workspacePath.trim()) {
    dirs.push(path.join(workspacePath, "node_modules", ".bin"));
    dirs.push(path.join(workspacePath, ".venv", "bin"));
    dirs.push(path.join(workspacePath, ".venv", "Scripts"));
  }
  return dirs;
}

function getEffectiveSystemSearchDirs(): string[] {
  const envDirs = (process.env.PATH || "")
    .split(path.delimiter)
    .map((d) => d.trim())
    .filter(Boolean);
  return Array.from(new Set([...envDirs, ...SYSTEM_SEARCH_DIRS]));
}

function normalizeCategoryFilter(
  category?: CommandCategoryId | CommandCategorySlug,
): CommandCategoryId | undefined {
  if (!category) return undefined;
  const upper = category.toUpperCase() as CommandCategoryId;
  if (upper in CATEGORY_LABELS) return upper;
  const lower = category.toLowerCase() as CommandCategorySlug;
  return CATEGORY_SLUG_TO_ID[lower];
}

function detectContainerRuntime(isGvisorSandbox: boolean): {
  containerType: RuntimeEnvironmentReport["containerType"];
  isContainer: boolean;
  systemdPid1: boolean;
} {
  let systemdPid1 = false;
  try {
    if (fs.existsSync("/proc/1/comm")) {
      systemdPid1 = fs.readFileSync("/proc/1/comm", "utf8").trim() === "systemd";
    }
  } catch {
    systemdPid1 = false;
  }

  if (isGvisorSandbox) {
    return { containerType: "gvisor", isContainer: true, systemdPid1 };
  }
  if (process.env.KUBERNETES_SERVICE_HOST) {
    return { containerType: "kubernetes", isContainer: true, systemdPid1 };
  }
  if (fs.existsSync("/run/.containerenv")) {
    return { containerType: "podman", isContainer: true, systemdPid1 };
  }
  if (fs.existsSync("/.dockerenv")) {
    return { containerType: "docker", isContainer: true, systemdPid1 };
  }
  return { containerType: "none", isContainer: false, systemdPid1 };
}

export function discoverAll107Commands(options?: Discover107CommandsOptions): {
  environment: RuntimeEnvironmentReport;
  runtime: RuntimeEnvironmentReport;
  totalCatalogCount: number;
  availableCount: number;
  unavailableCount: number;
  categorySummary: Record<CommandCategoryId, CategoryAvailabilitySummary>;
  commands: DiscoveredCommandCapability[];
} {
  const workspaceBinDirs = getWorkspaceLocalBinDirs(options?.workspacePath);
  const systemSearchDirs = getEffectiveSystemSearchDirs();
  const { nodeVersion, pythonVersion } = getNodeAndPythonInfo();
  const osRelease = os.release();
  const isGvisorSandbox = /gvisor/i.test(osRelease);
  const { containerType, isContainer, systemdPid1 } = detectContainerRuntime(isGvisorSandbox);
  const isReplit = Boolean(process.env.REPL_ID || process.env.REPL_SLUG);

  const resolvedBinCache = new Map<
    string,
    { path: string | null; source: DiscoveredCommandCapability["availabilitySource"] }
  >();

  const resolveBin = (def: CommandSpecDefinition) => {
    if (def.kind === "builtin") {
      return { path: "/bin/bash (builtin)", source: "bash_builtin" as const };
    }
    const cacheKey = `${def.binary}::${options?.workspacePath ?? ""}`;
    const cached = resolvedBinCache.get(cacheKey);
    if (cached) return cached;

    const wsPath = findExecutableInDirs(def.binary, workspaceBinDirs);
    if (wsPath) {
      const hit = { path: wsPath, source: "workspace_bin" as const };
      resolvedBinCache.set(cacheKey, hit);
      return hit;
    }
    const sysPath = findExecutableInDirs(def.binary, systemSearchDirs);
    if (sysPath) {
      const hit = { path: sysPath, source: "system_path" as const };
      resolvedBinCache.set(cacheKey, hit);
      return hit;
    }
    const miss = { path: null, source: "unavailable" as const };
    resolvedBinCache.set(cacheKey, miss);
    return miss;
  };

  const allDiscovered: DiscoveredCommandCapability[] = COMMAND_107_CATALOG.map((def) => {
    const resolved = resolveBin(def);
    const available = resolved.source !== "unavailable";
    return {
      ...def,
      available,
      executablePath: resolved.path,
      availabilitySource: resolved.source,
      timeoutAndCancelSupport:
        "Supports timeoutMs (default 120000ms) & AbortSignal process-tree kill (SIGTERM -> SIGKILL + PID jail teardown).",
      streamingSupport:
        "Streams bounded live stdout/stderr chunks via SSE with secret redaction; full logs stored up to 2MB when truncated.",
      ...(available
        ? {}
        : {
            unavailableReason:
              def.installMethod?.note ||
              `'${def.binary}' was not found in system PATH (${systemSearchDirs.slice(0, 8).join(":")}) or workspace bin directories.`,
          }),
    };
  });

  const availableCommandsCount = allDiscovered.filter((c) => c.available).length;
  const unavailableCommandsCount = COMMAND_107_CATALOG.length - availableCommandsCount;
  const combinedDirs = [...workspaceBinDirs, ...systemSearchDirs];
  const packageManagersAvailable = [
    "npm",
    "npx",
    "yarn",
    "pnpm",
    "pip",
    "pip3",
    "poetry",
    "cargo",
    "go",
    "apt",
    "brew",
    "dnf",
    "apk",
  ].filter((pm) => Boolean(findExecutableInDirs(pm, combinedDirs)));

  const databasesAvailable: string[] = ["sqlite (node:sqlite / db_execute / python3 sqlite3)"];
  for (const dbCli of ["psql", "sqlite3", "mysql", "redis-cli"]) {
    if (findExecutableInDirs(dbCli, combinedDirs)) {
      databasesAvailable.push(dbCli);
    }
  }

  const cloudClisAvailable = ["gh", "vercel", "aws", "kubectl", "terraform"].filter((cli) =>
    Boolean(findExecutableInDirs(cli, combinedDirs)),
  );
  const gitAvailable = Boolean(findExecutableInDirs("git", combinedDirs));
  const ghAvailable = Boolean(findExecutableInDirs("gh", combinedDirs));
  const dockerDaemonAvailable =
    Boolean(findExecutableInDirs("docker", combinedDirs)) && fs.existsSync("/var/run/docker.sock");

  const categorySummary = {} as Record<CommandCategoryId, CategoryAvailabilitySummary>;
  for (const catId of Object.keys(CATEGORY_LABELS) as CommandCategoryId[]) {
    const items = allDiscovered.filter((c) => c.category === catId);
    const avail = items.filter((c) => c.available).length;
    categorySummary[catId] = {
      category: catId,
      label: CATEGORY_LABELS[catId],
      total: items.length,
      available: avail,
      unavailable: items.length - avail,
    };
  }

  const normalizedCategory = normalizeCategoryFilter(options?.category);
  let filtered = allDiscovered;
  if (normalizedCategory) {
    filtered = filtered.filter((c) => c.category === normalizedCategory);
  }
  if (options?.onlyAvailable === true) {
    filtered = filtered.filter((c) => c.available === true);
  }

  const runtimeReport: RuntimeEnvironmentReport = {
    platform: process.platform,
    arch: process.arch,
    osRelease,
    isLinux: process.platform === "linux",
    isMacOS: process.platform === "darwin",
    isWindows: process.platform === "win32",
    isReplit,
    containerType,
    isGvisorSandbox,
    isContainer,
    systemdPid1,
    nodeVersion,
    pythonVersion,
    shellBinary:
      findExecutableInDirs("bash", systemSearchDirs) ??
      (process.platform === "win32" ? process.env.ComSpec || "cmd.exe" : "/bin/sh"),
    sandboxedExecution: process.platform === "linux",
    gitAvailable,
    ghAvailable,
    dockerDaemonAvailable,
    packageManagersAvailable,
    databasesAvailable,
    cloudClisAvailable,
    totalCatalogCommands: COMMAND_107_CATALOG.length,
    availableCommandsCount,
    unavailableCommandsCount,
    checkedAt: new Date().toISOString(),
  };

  return {
    environment: runtimeReport,
    runtime: runtimeReport,
    totalCatalogCount: COMMAND_107_CATALOG.length,
    availableCount: availableCommandsCount,
    unavailableCount: unavailableCommandsCount,
    categorySummary,
    commands: filtered,
  };
}

export function planMissingDependencyInstall(input: {
  commandOrBinary: string;
  workspacePath?: string;
}): DependencyInstallPlan {
  const clean = input.commandOrBinary.trim();
  const baseBin = path.posix.basename(clean.split(/\s+/)[0] || clean);
  const { commands } = discoverAll107Commands({ workspacePath: input.workspacePath });
  const match =
    commands.find((c) => c.id === clean) ??
    commands.find((c) => c.binary === baseBin);

  const workflowSteps = [
    "1. Detect missing executable in runtime PATH and workspace binaries.",
    "2. Explain missing tool/dependency and available alternatives.",
    "3. Identify workspace-local vs system-level installation method.",
    "4. Request explicit user approval if system/global mutation is required.",
    "5. Execute authorized install command.",
    `6. Verify availability with '${baseBin} --version' or equivalent check.`,
  ];

  if (match && match.available) {
    return {
      requested: clean,
      available: true,
      executablePath: match.executablePath,
      canInstallInWorkspace: true,
      requiresConfirmation: false,
      installMethod: "already_installed",
      suggestedInstallCommand: null,
      alternatives: match.fallbackAlternatives,
      verificationCommand: `${baseBin} --version`,
      workflowSteps,
      explanation: `'${clean}' is already available at ${match.executablePath}.`,
    };
  }

  if (match?.installMethod) {
    const canInstallInWorkspace = match.installMethod.sandboxPermitted;
    return {
      requested: clean,
      available: false,
      executablePath: null,
      canInstallInWorkspace,
      requiresConfirmation: true,
      installMethod: match.installMethod.manager,
      suggestedInstallCommand: canInstallInWorkspace ? match.installMethod.command : null,
      alternatives: match.fallbackAlternatives,
      verificationCommand: `${baseBin} --version`,
      workflowSteps,
      explanation: match.installMethod.note,
    };
  }

  const combinedDirs = [
    ...getWorkspaceLocalBinDirs(input.workspacePath),
    ...getEffectiveSystemSearchDirs(),
  ];
  const sysHit = findExecutableInDirs(baseBin, combinedDirs);
  if (sysHit) {
    return {
      requested: clean,
      available: true,
      executablePath: sysHit,
      canInstallInWorkspace: true,
      requiresConfirmation: false,
      installMethod: "already_installed",
      suggestedInstallCommand: null,
      alternatives: [],
      verificationCommand: `${baseBin} --version`,
      workflowSteps,
      explanation: `'${baseBin}' is available at ${sysHit}.`,
    };
  }

  return {
    requested: clean,
    available: false,
    executablePath: null,
    canInstallInWorkspace: false,
    requiresConfirmation: true,
    installMethod: "unsupported",
    suggestedInstallCommand: null,
    alternatives: [],
    verificationCommand: `${baseBin} --version`,
    workflowSteps,
    explanation: `Executable '${baseBin}' is not installed in the sandboxed runtime PATH. If it is a Node CLI package, install it in workspace with npm install -D <pkg> (with approval) or run via npx --yes <pkg>.`,
  };
}

export function verifyInstalledCommand(input: {
  commandOrBinary: string;
  workspacePath?: string;
}): InstalledDependencyVerification {
  const clean = input.commandOrBinary.trim();
  const baseBin = path.posix.basename(clean.split(/\s+/)[0] || clean);
  const combinedDirs = [
    ...getWorkspaceLocalBinDirs(input.workspacePath),
    ...getEffectiveSystemSearchDirs(),
  ];
  const exePath = findExecutableInDirs(baseBin, combinedDirs);
  if (!exePath) {
    return {
      command: clean,
      executablePath: null,
      verified: false,
      error: `Executable '${baseBin}' not found in PATH or workspace binaries after install.`,
    };
  }
  for (const flag of ["--version", "-V", "-v", "version"]) {
    try {
      const out = execFileSync(exePath, [flag], {
        cwd: input.workspacePath || process.cwd(),
        encoding: "utf8",
        timeout: 3000,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      return {
        command: clean,
        executablePath: exePath,
        verified: true,
        versionOutput: out.slice(0, 240) || `${baseBin} (${flag} ok)`,
      };
    } catch {
      // try next version flag
    }
  }
  return {
    command: clean,
    executablePath: exePath,
    verified: true,
    versionOutput: `Executable verified at ${exePath}`,
  };
}
