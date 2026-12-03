import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import http from "node:http";
import type { Request, Response } from "express";
import { getRegisteredProposal, isProposalPreviewable } from "./repository/patch-executor";
import { recordPreviewLifecycle } from "./ai/agent-runtime";
import { recordLocalLifecycle } from "./workspace/local-session";
import { promises as fs } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { resolvePnpmOrFallback } from "./workspace/runtime-bin";
import {
  injectPreviewConsoleBridge,
  rewriteRootRelativePreviewUrlsInCss,
  rewriteRootRelativePreviewUrlsInHtml,
  rewriteRootRelativePreviewUrlsInJs,
} from "./eren/eren-preview";

export type PreviewState = "starting" | "running" | "reloading" | "stopped" | "build_error" | "runtime_error";
export type PreviewStatus = {
  proposalId: string;
  state: PreviewState;
  url: string;
  command: string;
  output: string;
  startedAt?: string;
  updatedAt: string;
};

type PreviewProcess = PreviewStatus & { process?: ChildProcessWithoutNullStreams; port: number; workspaceRoot: string; entryFile?: string };
type PreviewTarget = { root: string; entryFile?: string; usesDevServer: boolean };
const previews = new Map<string, PreviewProcess>();
const MAX_OUTPUT = 12_000;
const previewCommand = ["exec", "vite", "--host", "127.0.0.1"];

function now() { return new Date().toISOString(); }
function isWithinDirectory(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}
async function readPreviewFile(root: string, relative: string): Promise<Buffer> {
  const canonicalRoot = await fs.realpath(root);
  const candidate = path.resolve(root, relative);
  if (!isWithinDirectory(canonicalRoot, candidate)) throw new Error("Unsafe preview path.");
  const canonicalCandidate = await fs.realpath(candidate);
  if (!isWithinDirectory(canonicalRoot, canonicalCandidate)) throw new Error("Unsafe preview path.");
  return fs.readFile(canonicalCandidate);
}
function publicStatus(item: PreviewProcess): PreviewStatus {
  const { process: _process, port: _port, ...status } = item;
  return status;
}
function append(item: PreviewProcess, value: string) {
  item.output = `${item.output}\n${value}`.trim().slice(-MAX_OUTPUT);
  item.updatedAt = now();
}
function eligible(proposalId: string, ownerId?: string) {
  const registered = getRegisteredProposal(proposalId);
  if (!registered) throw new Error("Preview requires a known proposal.");
  if (registered.ownerId && registered.ownerId !== ownerId) throw new Error("Preview access is limited to the owning user.");
  if (!isProposalPreviewable(proposalId)) throw new Error("Preview is available only after explicit approval and successful validation.");
  return registered;
}
function previewUrl(proposalId: string) {
  return `/api/preview/${encodeURIComponent(proposalId)}/`;
}
function lifecycle(proposalId: string, phase: "preview_starting" | "preview_ready" | "preview_failed", detail: string) {
  recordPreviewLifecycle(proposalId, phase, detail);
  recordLocalLifecycle(proposalId, phase, detail);
}
async function exists(filePath: string): Promise<boolean> {
  try { await fs.access(filePath); return true; } catch { return false; }
}
async function hasViteOrDevServerPackage(root: string): Promise<boolean> {
  const pkgPath = path.join(root, "package.json");
  if (!(await exists(pkgPath))) return false;
  try {
    const raw = await fs.readFile(pkgPath, "utf8");
    const parsed = JSON.parse(raw) as {
      scripts?: Record<string, string>;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const deps = { ...(parsed.dependencies ?? {}), ...(parsed.devDependencies ?? {}) };
    const scripts = parsed.scripts ?? {};
    if ("vite" in deps) return true;
    for (const key of ["dev", "start", "preview", "serve"]) {
      if (typeof scripts[key] === "string" && scripts[key].trim()) return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function resolvePreviewTarget(registered: NonNullable<ReturnType<typeof getRegisteredProposal>>): Promise<PreviewTarget> {
  if (registered.workspaceRoot) {
    const usesDevServer = await hasViteOrDevServerPackage(registered.workspaceRoot);
    return { root: registered.workspaceRoot, usesDevServer };
  }
  const files = registered.proposal.files.map((file) => file.path.replaceAll("\\", "/"));
  const html = files.find((file) => file.toLowerCase().endsWith(".html"));
  if (html && !html.endsWith("/index.html") && !html.endsWith("index.html")) {
    return { root: path.resolve(process.cwd(), path.dirname(html)), entryFile: path.basename(html), usesDevServer: false };
  }
  const packageFile = files.find((file) => path.posix.basename(file) === "package.json");
  if (packageFile) {
    const pkgRoot = path.resolve(process.cwd(), path.dirname(packageFile));
    if (await hasViteOrDevServerPackage(pkgRoot)) {
      return { root: pkgRoot, usesDevServer: true };
    }
  }
  if (html) return { root: path.resolve(process.cwd(), path.dirname(html)), usesDevServer: false };
  return { root: process.cwd(), usesDevServer: false };
}
function previewPort(proposalId: string): number {
  return 25000 + (parseInt(createHash("sha256").update(proposalId).digest("hex").slice(0, 4), 16) % 900);
}
async function waitForPort(port: number, timeoutMs = 18_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await new Promise<void>((resolve, reject) => {
        const request = http.get({ hostname: "127.0.0.1", port, path: "/" }, (response) => {
          response.resume();
          response.once("end", resolve);
        });
        request.once("error", reject);
        request.setTimeout(900, () => { request.destroy(); reject(new Error("timeout")); });
      });
      return true;
    } catch { await new Promise((resolve) => setTimeout(resolve, 180)); }
  }
  return false;
}
async function installProjectDependencies(root: string): Promise<{ ok: boolean; output: string }> {
  const installCmd = resolvePnpmOrFallback("pnpm", ["install", "--ignore-workspace", "--ignore-scripts", "--no-frozen-lockfile", "--prefer-offline"], root);
  const child = spawn(installCmd.command, installCmd.args, {
    cwd: root,
    shell: false,
    stdio: "pipe",
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", NODE_ENV: "development", CI: "true" },
  });
  let output = "";
  const appendOutput = (chunk: Buffer) => {
    output = `${output}\n${chunk.toString()}`.trim().slice(-MAX_OUTPUT);
  };
  child.stdout.on("data", appendOutput);
  child.stderr.on("data", appendOutput);
  return new Promise((resolve) => {
    child.once("error", (error) => resolve({ ok: false, output: `${output}\n${error.message}`.trim().slice(-MAX_OUTPUT) }));
    child.once("exit", (code) => resolve({ ok: code === 0, output }));
  });
}

export async function startPreview(proposalId: string, ownerId?: string): Promise<PreviewStatus> {
  const registered = eligible(proposalId, ownerId);
  const existing = previews.get(proposalId);
  if (existing?.process && !existing.process.killed) {
    existing.state = "reloading";
    existing.updatedAt = now();
    existing.process.kill("SIGTERM");
  }
  const target = await resolvePreviewTarget(registered);
  const port = target.usesDevServer ? previewPort(proposalId) : 0;
  const item: PreviewProcess = {
    proposalId, state: "starting", url: previewUrl(proposalId),
    command: target.usesDevServer ? "pnpm exec vite --host 127.0.0.1 --port <server-selected>" : "server-controlled static project preview",
    output: "", port, workspaceRoot: target.root, entryFile: target.entryFile, updatedAt: now(), startedAt: now(),
  };
  previews.set(proposalId, item);
  lifecycle(proposalId, "preview_starting", "The server selected the approved project entry point.");
  if (!target.usesDevServer) {
    const entry = path.join(target.root, target.entryFile ?? "index.html");
    if (!(await exists(entry))) {
      item.state = "build_error";
      append(item, "No supported project entry point was found. Add index.html, an HTML entry point, or package.json.");
      lifecycle(proposalId, "preview_failed", item.output);
      return publicStatus(item);
    }
    item.state = "running";
    lifecycle(proposalId, "preview_ready", "The approved project is ready in the Preview viewport.");
    return publicStatus(item);
  }
  const dependencies = await installProjectDependencies(target.root);
  if (!dependencies.ok) {
    item.state = "build_error";
    append(item, `Project dependency installation failed.${dependencies.output ? `\n${dependencies.output}` : ""}`);
    lifecycle(proposalId, "preview_failed", item.output);
    return publicStatus(item);
  }
  // Deliberately construct this command from constants. No request input is
  // accepted as an executable, argument, cwd, or environment variable.
  const viteCmd = resolvePnpmOrFallback("pnpm", [...previewCommand, "--port", String(port)], target.root);
  const child = spawn(viteCmd.command, viteCmd.args, {
    cwd: target.root,
    shell: false,
    stdio: "pipe",
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", NODE_ENV: "development", CI: "1" },
  });
  item.process = child;
  child.stdout.on("data", (chunk: Buffer) => append(item, chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => append(item, chunk.toString()));
  child.once("error", (error) => { item.state = "runtime_error"; append(item, error.message); lifecycle(proposalId, "preview_failed", error.message); });
  child.once("exit", (code) => {
    if (item.state !== "running" && item.state !== "starting" && item.state !== "reloading") return;
    item.state = code === 0 ? "stopped" : "runtime_error";
    append(item, `Preview process exited with code ${code ?? "unknown"}.`);
    if (item.state === "runtime_error") lifecycle(proposalId, "preview_failed", item.output);
  });
  const ready = await waitForPort(port);
  if (ready && child.exitCode === null) {
    item.state = "running"; item.updatedAt = now();
    lifecycle(proposalId, "preview_ready", "The approved project runtime is ready in the Preview viewport.");
  } else if (item.state === "starting" || item.state === "reloading") {
    item.state = "build_error"; append(item, "The approved project did not start within the safe startup window."); lifecycle(proposalId, "preview_failed", item.output); child.kill("SIGTERM");
  }
  return publicStatus(item);
}

export function getPreview(proposalId: string, ownerId?: string): PreviewStatus {
  const registered = eligible(proposalId, ownerId);
  const item = previews.get(proposalId);
  if (!item) return { proposalId, state: "stopped", url: previewUrl(proposalId), command: "server-controlled approved project preview", output: "", updatedAt: now() };
  return publicStatus(item);
}
export async function stopPreview(proposalId: string, ownerId?: string): Promise<PreviewStatus> {
  eligible(proposalId, ownerId);
  const item = previews.get(proposalId);
  if (item?.process && !item.process.killed) item.process.kill("SIGTERM");
  if (item) { item.state = "stopped"; item.updatedAt = now(); return publicStatus(item); }
  return getPreview(proposalId);
}
export async function proxyPreview(req: Request, res: Response, proposalId: string, ownerId?: string): Promise<void> {
  const registered = getRegisteredProposal(proposalId);
  if (!registered || (registered.ownerId && registered.ownerId !== ownerId)) { res.status(404).json({ error: "Preview not found." }); return; }
  const item = previews.get(proposalId);
  if (!item || item.state !== "running") { res.status(409).json({ error: "Preview is not running." }); return; }
  const basePrefix = `/api/preview/${encodeURIComponent(proposalId)}`;
  const rawSubpath = req.originalUrl.replace(basePrefix, "") || "/";
  const subpathNoQuery = rawSubpath.split("?")[0] || "/";
  if (subpathNoQuery === "/_aistudio-iframe.js") {
    res.setHeader("Cache-Control", "no-store");
    res.status(200).type("application/javascript; charset=utf-8").send("/* Nested preview iframe isolation */\n");
    return;
  }
  if (item.port === 0) {
    const relative = subpathNoQuery === "/" ? item.entryFile ?? "index.html" : subpathNoQuery.replace(/^\/+/, "");
    try {
      const content = await readPreviewFile(item.workspaceRoot, relative);
      const isHtml = relative.endsWith(".html") || relative.endsWith(".htm");
      const isJs = /\.(?:[mc]?js|tsx?|jsx)$/i.test(relative);
      const isCss = relative.endsWith(".css");
      const type = isHtml ? "text/html; charset=utf-8" : isCss ? "text/css; charset=utf-8" : isJs ? "application/javascript; charset=utf-8" : relative.endsWith(".json") ? "application/json; charset=utf-8" : relative.endsWith(".svg") ? "image/svg+xml" : "application/octet-stream";
      res.setHeader("Cache-Control", "no-store");
      if (isHtml) {
        const rewritten = injectPreviewConsoleBridge(
          rewriteRootRelativePreviewUrlsInHtml(content.toString("utf8"), basePrefix, subpathNoQuery),
          basePrefix,
        );
        res.type(type).send(rewritten);
      } else if (isJs) {
        res.type(type).send(rewriteRootRelativePreviewUrlsInJs(content.toString("utf8"), basePrefix));
      } else if (isCss) {
        res.type(type).send(rewriteRootRelativePreviewUrlsInCss(content.toString("utf8"), basePrefix));
      } else {
        res.type(type).send(content);
      }
    } catch {
      res.status(404).json({ error: "Preview file not found." });
    }
    return;
  }
  const proxy = http.request(
    {
      hostname: "127.0.0.1",
      port: item.port,
      path: rawSubpath,
      method: req.method,
      headers: {
        accept: req.headers.accept ?? "*/*",
        "accept-encoding": "identity",
      },
    },
    (upstream) => {
      const upstreamStatus = upstream.statusCode ?? 502;
      const contentType = String(upstream.headers["content-type"] ?? "");
      const lowerCt = contentType.toLowerCase();
      const isHtml = lowerCt.includes("text/html");
      const isJs =
        lowerCt.includes("javascript") ||
        lowerCt.includes("ecmascript") ||
        /\.(?:[mc]?js|tsx?|jsx)$/i.test(subpathNoQuery);
      const isCss = lowerCt.includes("text/css") || /\.css$/i.test(subpathNoQuery);
      for (const [key, value] of Object.entries(upstream.headers)) {
        const lower = key.toLowerCase();
        if (
          value &&
          ![
            "set-cookie",
            "connection",
            "transfer-encoding",
            "content-length",
            "content-security-policy",
            "content-security-policy-report-only",
            "x-frame-options",
            "cache-control",
          ].includes(lower)
        ) {
          res.setHeader(key, value);
        }
      }
      res.setHeader("Cache-Control", "no-store");
      const contentDisposition = String(upstream.headers["content-disposition"] ?? "").toLowerCase();
      const canSniffHtml =
        req.method !== "HEAD" &&
        !isHtml &&
        !isJs &&
        !isCss &&
        !contentDisposition.includes("attachment") &&
        (!lowerCt || lowerCt.startsWith("text/plain") || lowerCt === "application/octet-stream");
      const handleBufferedText = (rawText: string, detectedHtml: boolean) => {
        const effectiveHtml = isHtml || detectedHtml;
        const transformed = effectiveHtml
          ? injectPreviewConsoleBridge(
              rewriteRootRelativePreviewUrlsInHtml(rawText, basePrefix, subpathNoQuery),
              basePrefix,
            )
          : isJs
            ? rewriteRootRelativePreviewUrlsInJs(rawText, basePrefix)
            : rewriteRootRelativePreviewUrlsInCss(rawText, basePrefix);
        const accept = String(req.headers.accept ?? "").toLowerCase();
        const bypassWarmup =
          effectiveHtml &&
          (upstreamStatus === 502 || upstreamStatus === 503 || upstreamStatus === 504) &&
          accept.includes("text/html");
        res.status(bypassWarmup ? 200 : upstreamStatus);
        if (bypassWarmup) res.setHeader("X-Preview-Status", String(upstreamStatus));
        res.type(
          detectedHtml
            ? "text/html; charset=utf-8"
            : contentType ||
                (isHtml
                  ? "text/html; charset=utf-8"
                  : isJs
                    ? "application/javascript; charset=utf-8"
                    : "text/css; charset=utf-8"),
        );
        res.send(Buffer.from(transformed, "utf8"));
      };
      if (req.method !== "HEAD" && (isHtml || isJs || isCss)) {
        const chunks: Buffer[] = [];
        let total = 0;
        upstream.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total <= 15 * 1024 * 1024) chunks.push(chunk);
        });
        upstream.on("end", () => {
          handleBufferedText(Buffer.concat(chunks).toString("utf8"), false);
        });
        return;
      }
      if (canSniffHtml) {
        const peekChunks: Buffer[] = [];
        let peekBytes = 0;
        let resolvedAsStream = false;
        const looksLikeHtmlDoc = (buf: Buffer): boolean => {
          const lead = buf.toString("utf8").replace(/^\uFEFF/, "").trimStart();
          return /^(?:<!doctype\s+html\b|<html\b)/i.test(lead);
        };
        const onData = (chunk: Buffer) => {
          if (resolvedAsStream) return;
          if (peekBytes < 15 * 1024 * 1024) {
            peekChunks.push(chunk);
          }
          peekBytes += chunk.length;
          const combined = Buffer.concat(peekChunks);
          const trimmed = combined.toString("utf8").replace(/^\uFEFF/, "").trimStart();
          if (trimmed.length >= 16 || peekBytes >= 4096) {
            if (looksLikeHtmlDoc(combined)) {
              // Keep buffering remainder for full HTML bridge + URL rewrite
              return;
            }
            resolvedAsStream = true;
            upstream.removeListener("data", onData);
            upstream.removeListener("end", onEnd);
            res.status(upstreamStatus);
            res.write(combined);
            upstream.pipe(res);
          }
        };
        const onEnd = () => {
          if (resolvedAsStream) return;
          const combined = Buffer.concat(peekChunks);
          if (looksLikeHtmlDoc(combined)) {
            handleBufferedText(combined.toString("utf8"), true);
          } else {
            res.status(upstreamStatus);
            if (combined.length > 0) res.write(combined);
            res.end();
          }
        };
        upstream.on("data", onData);
        upstream.on("end", onEnd);
        return;
      }
      res.status(upstreamStatus);
      upstream.pipe(res);
    },
  );
  proxy.once("error", () => {
    if (!res.headersSent) {
      const accept = String(req.headers.accept ?? "").toLowerCase();
      if (accept.includes("text/html") && !accept.includes("application/json")) {
        res.status(200).setHeader("X-Preview-Status", "502");
        res.setHeader("Cache-Control", "no-store");
        res.type("text/html; charset=utf-8").send(
          `<!doctype html><html><body style="background:#09090b;color:#f4f4f5;font-family:system-ui,sans-serif;padding:24px;"><h2>Preview runtime unavailable (502)</h2><p>The approved preview server on port ${item.port} is not reachable.</p></body></html>`,
        );
      } else {
        res.status(502).json({ error: "Preview runtime became unavailable." });
      }
    } else {
      res.end();
    }
  });
  proxy.end();
}