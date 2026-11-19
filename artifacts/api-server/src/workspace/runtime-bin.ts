import { existsSync } from "node:fs";
import path from "node:path";

export function hasExecutableInPath(name: string): boolean {
  const pathValue = process.env.PATH ?? "";
  if (!pathValue) return false;
  const suffix = process.platform === "win32" ? ".exe" : "";
  for (const dir of pathValue.split(path.delimiter)) {
    if (!dir) continue;
    if (existsSync(path.join(dir, `${name}${suffix}`))) {
      return true;
    }
  }
  return false;
}

export function resolveLocalBinary(
  startDir: string,
  tool: string,
): { command: string; prefixArgs: string[] } {
  const suffix = process.platform === "win32" ? ".cmd" : "";
  let current = path.resolve(startDir);
  while (true) {
    const candidate = path.join(current, "node_modules", ".bin", `${tool}${suffix}`);
    if (existsSync(candidate)) {
      return { command: candidate, prefixArgs: [] };
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  if (hasExecutableInPath("pnpm")) {
    return { command: "pnpm", prefixArgs: ["exec", tool] };
  }
  return { command: "npx", prefixArgs: ["--no-install", tool] };
}

export function resolvePnpmOrFallback(
  command: string,
  args: string[],
  cwd: string,
): { command: string; args: string[] } {
  if (command !== "pnpm" || hasExecutableInPath("pnpm")) {
    return { command, args };
  }
  if (args[0] === "exec" && args[1]) {
    const bin = resolveLocalBinary(cwd, args[1]);
    return { command: bin.command, args: [...bin.prefixArgs, ...args.slice(2)] };
  }
  if (args[0] === "--filter" && args[1] && args[2] === "run" && args[3]) {
    return {
      command: "npm",
      args: ["run", args[3], `--workspace=${args[1]}`, ...args.slice(4)],
    };
  }
  if (args[0] === "run") {
    return { command: "npm", args: ["run", ...args.slice(1)] };
  }
  if (args[0] === "test" && args.length === 1) {
    return { command: "npm", args: ["test"] };
  }
  if (args[0] === "--version") {
    return { command: "npm", args: ["--version"] };
  }
  if (args[0] === "install") {
    return {
      command: "npm",
      args: ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline", "--workspaces=false"],
    };
  }
  return { command: "npm", args };
}
