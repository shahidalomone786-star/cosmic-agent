import path from "node:path";
import ts from "typescript";
import type { WorkspaceDiagnosticItem } from "./pix-studio-service";

export interface SourceFileInput {
  path: string;
  content: string;
}

const VIRTUAL_AMBIENT_DECLS = `
declare var console: {
  log(...args: any[]): void;
  warn(...args: any[]): void;
  error(...args: any[]): void;
  info(...args: any[]): void;
  debug(...args: any[]): void;
};
declare var process: {
  env: Record<string, string | undefined>;
  argv: string[];
  cwd(): string;
  exit(code?: number): never;
  version: string;
};
declare var Buffer: {
  from(input: any, encoding?: string): any;
  byteLength(input: string, encoding?: string): number;
  alloc(size: number): any;
  concat(list: any[]): any;
};
declare function setTimeout(cb: (...args: any[]) => void, ms?: number): any;
declare function clearTimeout(id: any): void;
declare function setInterval(cb: (...args: any[]) => void, ms?: number): any;
declare function clearInterval(id: any): void;
declare function fetch(input: any, init?: any): Promise<any>;
declare function require(id: string): any;
declare var module: { exports: any };
declare var exports: any;
declare var __dirname: string;
declare var __filename: string;
declare namespace JSX {
  interface IntrinsicElements {
    [elemName: string]: any;
  }
}
`;

function computeJsonLineAndColumn(content: string, errorMessage: string): { line: number; column: number } {
  const posMatch = /position\s+(\d+)/i.exec(errorMessage);
  if (posMatch) {
    const offset = Number(posMatch[1]);
    if (!Number.isNaN(offset) && offset >= 0) {
      const slice = content.slice(0, offset);
      const lines = slice.split("\n");
      return {
        line: lines.length,
        column: (lines[lines.length - 1]?.length ?? 0) + 1,
      };
    }
  }
  return { line: 1, column: 1 };
}

export function analyzeWorkspaceWithTypeScriptCompiler(
  workspaceRoot: string,
  files: SourceFileInput[],
): WorkspaceDiagnosticItem[] {
  const diagnostics: WorkspaceDiagnosticItem[] = [];
  const fileMap = new Map<string, SourceFileInput>();
  const tsRootNames: string[] = [];

  for (const file of files) {
    const normalizedRel = file.path.replaceAll("\\", "/");
    fileMap.set(normalizedRel, file);

    if (normalizedRel.endsWith(".json")) {
      try {
        JSON.parse(file.content);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Invalid JSON syntax";
        const loc = computeJsonLineAndColumn(file.content, msg);
        diagnostics.push({
          id: `json-${normalizedRel}-${loc.line}:${loc.column}`,
          file: normalizedRel,
          line: loc.line,
          column: loc.column,
          severity: "error",
          message: msg,
          source: "json",
        });
      }
      continue;
    }

    if (/\.(ts|tsx|js|jsx|mjs|cjs)$/i.test(normalizedRel)) {
      tsRootNames.push(path.posix.join("/workspace", normalizedRel));
    }
  }

  if (tsRootNames.length === 0) {
    return diagnostics;
  }

  const virtualLibPath = "/workspace/__cosmic_ambient__.d.ts";
  const compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowJs: true,
    checkJs: true,
    jsx: ts.JsxEmit.Preserve,
    strict: true,
    noEmit: true,
    noUnusedLocals: true,
    noUnusedParameters: true,
    skipLibCheck: true,
    noLib: false,
  };

  const defaultHost = ts.createCompilerHost(compilerOptions, true);

  const resolveVirtualRel = (fileName: string): string | null => {
    const normalized = fileName.replaceAll("\\", "/");
    if (normalized.startsWith("/workspace/")) {
      return normalized.slice("/workspace/".length);
    }
    const relToRoot = path.posix.relative(workspaceRoot.replaceAll("\\", "/"), normalized);
    if (!relToRoot.startsWith("..") && !path.posix.isAbsolute(relToRoot)) {
      return relToRoot;
    }
    return null;
  };

  const customHost: ts.CompilerHost = {
    ...defaultHost,
    getCurrentDirectory: () => "/workspace",
    fileExists: (fileName: string) => {
      if (fileName === virtualLibPath) return true;
      const rel = resolveVirtualRel(fileName);
      if (rel && fileMap.has(rel)) return true;
      return defaultHost.fileExists(fileName);
    },
    readFile: (fileName: string) => {
      if (fileName === virtualLibPath) return VIRTUAL_AMBIENT_DECLS;
      const rel = resolveVirtualRel(fileName);
      if (rel && fileMap.has(rel)) return fileMap.get(rel)!.content;
      return defaultHost.readFile(fileName);
    },
    getSourceFile: (fileName: string, languageVersionOrOptions: ts.ScriptTarget | ts.CreateSourceFileOptions) => {
      if (fileName === virtualLibPath) {
        return ts.createSourceFile(fileName, VIRTUAL_AMBIENT_DECLS, languageVersionOrOptions, true);
      }
      const rel = resolveVirtualRel(fileName);
      if (rel && fileMap.has(rel)) {
        return ts.createSourceFile(
          fileName,
          fileMap.get(rel)!.content,
          languageVersionOrOptions,
          true,
        );
      }
      return defaultHost.getSourceFile(fileName, languageVersionOrOptions);
    },
  };

  const program = ts.createProgram([...tsRootNames, virtualLibPath], compilerOptions, customHost);

  for (const rootFile of tsRootNames) {
    const sourceFile = program.getSourceFile(rootFile);
    if (!sourceFile) continue;
    const relPath = resolveVirtualRel(sourceFile.fileName);
    if (!relPath || relPath === "__cosmic_ambient__.d.ts") continue;

    const allFileDiags = [
      ...program.getSyntacticDiagnostics(sourceFile),
      ...program.getSemanticDiagnostics(sourceFile),
    ];

    for (const d of allFileDiags) {
      const start = d.start ?? 0;
      const pos = sourceFile.getLineAndCharacterOfPosition(start);
      const line = pos.line + 1;
      const column = pos.character + 1;
      const msgText = ts.flattenDiagnosticMessageText(d.messageText, "\n");
      const severity: WorkspaceDiagnosticItem["severity"] =
        d.category === ts.DiagnosticCategory.Error
          ? "error"
          : d.category === ts.DiagnosticCategory.Warning
            ? "warning"
            : d.reportsUnnecessary
              ? "warning"
              : "info";

      diagnostics.push({
        id: `ts-${relPath}-${line}:${column}-${d.code}`,
        file: relPath,
        line,
        column,
        severity: d.reportsUnnecessary && severity === "error" ? "warning" : severity,
        message: `TS${d.code}: ${msgText}`,
        source: `typescript (TS${d.code})`,
      });
    }
  }

  return diagnostics;
}
