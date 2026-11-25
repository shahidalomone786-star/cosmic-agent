import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  assertKeyVaultConfigured,
  deriveOwnerSubkey,
  KeyVaultDisabledError,
} from "../../keys/key-vault-crypto";

export interface StoredArtifactObject {
  backend: "local_disk" | "external_store" | "memory_fallback";
  storageKey: string;
  sha256: string;
  byteLength: number;
  mimeType: string;
  storedAt: string;
}

export interface ArtifactStorageBackend {
  readonly name: StoredArtifactObject["backend"];
  putObject(input: {
    storageKey: string;
    buffer: Buffer;
    mimeType: string;
    metadata?: Record<string, string>;
  }): Promise<StoredArtifactObject>;
  getObject(storageKey: string): Promise<Buffer | null>;
  deleteObject(storageKey: string): Promise<void>;
  listKeys?(prefix?: string): Promise<string[]>;
}

interface ArtifactMetaEntry {
  screenshotId: string;
  userId: string;
  browserSessionId: string;
  tabId: string;
  storageKey: string;
  mimeType: "image/jpeg" | "image/png" | "image/webp";
  width: number;
  height: number;
  byteLength: number;
  sha256: string;
  plaintextSha256?: string;
  encrypted?: boolean;
  iv?: string;
  tag?: string;
  keyVersion?: number;
  capturedAt: string;
  expiresAtMs: number;
  fullPage?: boolean;
  isElementScreenshot?: boolean;
}

function metaKeyForStorageKey(storageKey: string): string {
  return `${sanitizeStorageKey(storageKey)}.meta.json`;
}

function defaultArtifactsDirectory(): string {
  if (process.env.COSMIC_ARTIFACTS_DIR?.trim()) {
    return path.resolve(process.env.COSMIC_ARTIFACTS_DIR.trim());
  }
  const baseDataDir = process.env.COSMIC_DATA_DIR?.trim()
    ? path.resolve(process.env.COSMIC_DATA_DIR.trim())
    : path.resolve(process.cwd(), ".cosmic-data");
  return path.join(baseDataDir, "artifacts");
}

function sanitizeStorageKey(rawKey: string): string {
  const normalized = rawKey.replaceAll("\\", "/").replace(/^\/+/, "");
  if (!normalized || normalized.includes("..") || /\u0000/.test(normalized)) {
    throw new Error(`Invalid artifact storageKey '${rawKey}'.`);
  }
  return normalized;
}

export class LocalDurableArtifactBackend implements ArtifactStorageBackend {
  readonly name = "local_disk" as const;
  private readonly rootDir: string;

  constructor(rootDir?: string) {
    this.rootDir = rootDir ? path.resolve(rootDir) : defaultArtifactsDirectory();
  }

  private resolveSafePath(storageKey: string): string {
    const clean = sanitizeStorageKey(storageKey);
    const full = path.resolve(this.rootDir, clean);
    if (!full.startsWith(this.rootDir + path.sep) && full !== this.rootDir) {
      throw new Error("Artifact path escaped storage root.");
    }
    return full;
  }

  async putObject(input: {
    storageKey: string;
    buffer: Buffer;
    mimeType: string;
  }): Promise<StoredArtifactObject> {
    const full = this.resolveSafePath(input.storageKey);
    await fs.mkdir(path.dirname(full), { recursive: true });
    const tmp = `${full}.${process.pid}.${crypto.randomUUID().slice(0, 6)}.tmp`;
    await fs.writeFile(tmp, input.buffer);
    await fs.rename(tmp, full);
    const sha256 = crypto.createHash("sha256").update(input.buffer).digest("hex");
    return {
      backend: this.name,
      storageKey: sanitizeStorageKey(input.storageKey),
      sha256,
      byteLength: input.buffer.byteLength,
      mimeType: input.mimeType,
      storedAt: new Date().toISOString(),
    };
  }

  async getObject(storageKey: string): Promise<Buffer | null> {
    try {
      const full = this.resolveSafePath(storageKey);
      return await fs.readFile(full);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return null;
      }
      throw err;
    }
  }

  async deleteObject(storageKey: string): Promise<void> {
    try {
      const full = this.resolveSafePath(storageKey);
      await fs.unlink(full);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw err;
      }
    }
  }

  async listKeys(prefix?: string): Promise<string[]> {
    const cleanPrefix = prefix ? sanitizeStorageKey(prefix).replace(/\/+$/, "") : "";
    const startDir = cleanPrefix ? this.resolveSafePath(cleanPrefix) : this.rootDir;
    const keys: string[] = [];

    const walk = async (dir: string): Promise<void> => {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          return;
        }
        throw err;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile()) {
          const rel = path.relative(this.rootDir, full).replaceAll("\\", "/");
          keys.push(rel);
        }
      }
    };

    await walk(startDir);
    return keys;
  }
}

export class DurableBrowserArtifactStore {
  private backend: ArtifactStorageBackend;
  private readonly indexById = new Map<string, ArtifactMetaEntry>();

  constructor(backend?: ArtifactStorageBackend) {
    this.backend = backend ?? new LocalDurableArtifactBackend();
  }

  setBackend(backend: ArtifactStorageBackend): void {
    this.backend = backend;
  }

  getBackend(): ArtifactStorageBackend {
    return this.backend;
  }

  private async readMetaSidecar(metaKey: string): Promise<ArtifactMetaEntry | null> {
    const raw = await this.backend.getObject(metaKey).catch(() => null);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw.toString("utf8")) as ArtifactMetaEntry;
      if (
        parsed &&
        typeof parsed.screenshotId === "string" &&
        typeof parsed.userId === "string" &&
        typeof parsed.storageKey === "string" &&
        typeof parsed.expiresAtMs === "number"
      ) {
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  }

  async saveScreenshotArtifact(input: {
    screenshotId: string;
    userId: string;
    browserSessionId: string;
    tabId: string;
    mimeType: "image/jpeg" | "image/png" | "image/webp";
    buffer: Buffer;
    width: number;
    height: number;
    capturedAt: string;
    ttlMs?: number;
    fullPage?: boolean;
    isElementScreenshot?: boolean;
    encrypt?: boolean;
    masterKeyOverride?: Buffer;
  }): Promise<{
    storageBackend: StoredArtifactObject["backend"];
    storageKey: string;
    sha256: string;
    byteLength: number;
    expiresAt: Date;
    encrypted: boolean;
  }> {
    const plaintextSha256 = crypto
      .createHash("sha256")
      .update(input.buffer)
      .digest("hex");

    let payloadBuffer = input.buffer;
    let encryptedMeta:
      | {
          encrypted: true;
          iv: string;
          tag: string;
          keyVersion: number;
        }
      | { encrypted: false } = { encrypted: false };

    const shouldEncrypt = input.encrypt !== false;
    if (shouldEncrypt) {
      try {
        let keyVersion = 1;
        let subkey: Buffer;
        if (input.masterKeyOverride) {
          subkey = deriveOwnerSubkey(
            `cb-evidence:${input.userId}`,
            keyVersion,
            input.masterKeyOverride,
          );
        } else {
          const active = assertKeyVaultConfigured();
          keyVersion = active.keyVersion;
          subkey = deriveOwnerSubkey(
            `cb-evidence:${input.userId}`,
            keyVersion,
            active.masterKey,
          );
        }
        const iv = crypto.randomBytes(12);
        const aad = Buffer.from(
          `${input.userId}|${input.browserSessionId}|${input.screenshotId}|evidence|v${keyVersion}`,
          "utf8",
        );
        const cipher = crypto.createCipheriv("aes-256-gcm", subkey, iv, {
          authTagLength: 16,
        });
        cipher.setAAD(aad);
        payloadBuffer = Buffer.concat([
          cipher.update(input.buffer),
          cipher.final(),
        ]);
        const tag = cipher.getAuthTag();
        encryptedMeta = {
          encrypted: true,
          iv: iv.toString("base64"),
          tag: tag.toString("base64"),
          keyVersion,
        };
      } catch (err) {
        if (!(err instanceof KeyVaultDisabledError) && input.encrypt === true) {
          throw err;
        }
        // KeyVault disabled in minimal local test without master key: keep explicit unencrypted marker
        encryptedMeta = { encrypted: false };
        payloadBuffer = input.buffer;
      }
    }

    const ext =
      input.mimeType === "image/png"
        ? "png"
        : input.mimeType === "image/webp"
          ? "webp"
          : "jpg";
    const storageKey = `${input.userId}/${input.browserSessionId}/${input.screenshotId}.${ext}${encryptedMeta.encrypted ? ".enc" : ""}`;
    const stored = await this.backend.putObject({
      storageKey,
      buffer: payloadBuffer,
      mimeType: encryptedMeta.encrypted
        ? "application/octet-stream"
        : input.mimeType,
      metadata: {
        userId: input.userId,
        browserSessionId: input.browserSessionId,
        screenshotId: input.screenshotId,
        encrypted: String(encryptedMeta.encrypted),
      },
    });
    const ttlMs = Math.max(1_000, input.ttlMs ?? 24 * 60 * 60 * 1000);
    const expiresAtMs = Date.now() + ttlMs;
    const entry: ArtifactMetaEntry = {
      screenshotId: input.screenshotId,
      userId: input.userId,
      browserSessionId: input.browserSessionId,
      tabId: input.tabId,
      storageKey: stored.storageKey,
      mimeType: input.mimeType,
      width: input.width,
      height: input.height,
      byteLength: input.buffer.byteLength,
      sha256: stored.sha256,
      plaintextSha256,
      ...(encryptedMeta.encrypted
        ? {
            encrypted: true,
            iv: encryptedMeta.iv,
            tag: encryptedMeta.tag,
            keyVersion: encryptedMeta.keyVersion,
          }
        : { encrypted: false }),
      capturedAt: input.capturedAt,
      expiresAtMs,
      ...(input.fullPage ? { fullPage: true } : {}),
      ...(input.isElementScreenshot ? { isElementScreenshot: true } : {}),
    };
    this.indexById.set(input.screenshotId, entry);
    await this.backend.putObject({
      storageKey: metaKeyForStorageKey(stored.storageKey),
      buffer: Buffer.from(JSON.stringify(entry), "utf8"),
      mimeType: "application/json",
    });
    return {
      storageBackend: stored.backend,
      storageKey: stored.storageKey,
      sha256: plaintextSha256,
      byteLength: input.buffer.byteLength,
      expiresAt: new Date(expiresAtMs),
      encrypted: encryptedMeta.encrypted,
    };
  }

  async loadScreenshotBuffer(input: {
    userId: string;
    storageKey: string;
    expectedSha256?: string;
  }): Promise<Buffer | null> {
    const clean = sanitizeStorageKey(input.storageKey);
    if (!clean.startsWith(`${input.userId}/`)) {
      return null;
    }
    const buf = await this.backend.getObject(clean);
    if (!buf) return null;
    if (input.expectedSha256) {
      const actual = crypto.createHash("sha256").update(buf).digest("hex");
      if (actual !== input.expectedSha256) {
        throw new Error("Artifact integrity verification failed (SHA-256 mismatch).");
      }
    }
    return buf;
  }

  async loadByScreenshotId(
    userId: string,
    screenshotId: string,
    fallbackStorageKey?: string,
    browserSessionId?: string,
    masterKeyOverride?: Buffer,
  ): Promise<{ buffer: Buffer; mimeType?: "image/jpeg" | "image/png" | "image/webp"; storageKey?: string; width?: number; height?: number; capturedAt?: string; encrypted?: boolean } | null> {
    let meta = this.indexById.get(screenshotId) ?? null;
    if (!meta && fallbackStorageKey && fallbackStorageKey.startsWith(`${userId}/`)) {
      meta = await this.readMetaSidecar(metaKeyForStorageKey(fallbackStorageKey));
    }
    if (!meta && browserSessionId) {
      for (const ext of ["jpg.enc", "png.enc", "webp.enc", "jpg", "png", "webp"] as const) {
        const key = `${userId}/${browserSessionId}/${screenshotId}.${ext}`;
        const sidecar = await this.readMetaSidecar(metaKeyForStorageKey(key));
        if (sidecar) {
          meta = sidecar;
          break;
        }
      }
    }
    if (!meta && typeof this.backend.listKeys === "function") {
      const userKeys = await this.backend.listKeys(userId).catch(() => [] as string[]);
      const matchingMetaKey = userKeys.find(
        (k) => k.endsWith(".meta.json") && k.includes(`/${screenshotId}.`),
      );
      if (matchingMetaKey) {
        meta = await this.readMetaSidecar(matchingMetaKey);
      }
    }

    if (meta) {
      if (meta.userId !== userId) return null;
      this.indexById.set(screenshotId, meta);
      if (meta.expiresAtMs <= Date.now()) {
        await this.deleteByKey(meta.storageKey);
        this.indexById.delete(screenshotId);
        return null;
      }
      const rawBuffer = await this.loadScreenshotBuffer({
        userId,
        storageKey: meta.storageKey,
        expectedSha256: meta.sha256,
      });
      if (!rawBuffer) return null;

      let outputBuffer = rawBuffer;
      if (meta.encrypted && meta.iv && meta.tag) {
        const keyVersion = meta.keyVersion ?? 1;
        const subkey = deriveOwnerSubkey(
          `cb-evidence:${userId}`,
          keyVersion,
          masterKeyOverride,
        );
        const iv = Buffer.from(meta.iv, "base64");
        const tag = Buffer.from(meta.tag, "base64");
        const aad = Buffer.from(
          `${meta.userId}|${meta.browserSessionId}|${meta.screenshotId}|evidence|v${keyVersion}`,
          "utf8",
        );
        const decipher = crypto.createDecipheriv("aes-256-gcm", subkey, iv, {
          authTagLength: 16,
        });
        decipher.setAAD(aad);
        decipher.setAuthTag(tag);
        outputBuffer = Buffer.concat([
          decipher.update(rawBuffer),
          decipher.final(),
        ]);
        if (meta.plaintextSha256) {
          const actualPlain = crypto
            .createHash("sha256")
            .update(outputBuffer)
            .digest("hex");
          if (actualPlain !== meta.plaintextSha256) {
            throw new Error(
              "Decrypted artifact integrity verification failed (plaintext SHA-256 mismatch).",
            );
          }
        }
      }

      return {
        buffer: outputBuffer,
        mimeType: meta.mimeType,
        storageKey: meta.storageKey,
        width: meta.width,
        height: meta.height,
        capturedAt: meta.capturedAt,
        encrypted: Boolean(meta.encrypted),
      };
    }

    if (fallbackStorageKey) {
      const buffer = await this.loadScreenshotBuffer({
        userId,
        storageKey: fallbackStorageKey,
      });
      if (buffer) {
        return { buffer, storageKey: fallbackStorageKey };
      }
    }
    if (browserSessionId) {
      const candidates: Array<{ ext: string; mime: "image/jpeg" | "image/png" | "image/webp" }> = [
        { ext: "jpg", mime: "image/jpeg" },
        { ext: "png", mime: "image/png" },
        { ext: "webp", mime: "image/webp" },
      ];
      for (const candidate of candidates) {
        const key = `${userId}/${browserSessionId}/${screenshotId}.${candidate.ext}`;
        const buffer = await this.loadScreenshotBuffer({ userId, storageKey: key });
        if (buffer) {
          return {
            buffer,
            mimeType: candidate.mime,
            storageKey: key,
          };
        }
      }
    }
    return null;
  }

  async deleteByKey(storageKey: string): Promise<void> {
    const clean = sanitizeStorageKey(storageKey);
    await this.backend.deleteObject(clean);
    await this.backend.deleteObject(metaKeyForStorageKey(clean)).catch(() => undefined);
  }

  async deleteForSession(userId: string, browserSessionId: string): Promise<number> {
    let removed = 0;
    const seenKeys = new Set<string>();
    for (const [id, meta] of this.indexById.entries()) {
      if (meta.userId === userId && meta.browserSessionId === browserSessionId) {
        seenKeys.add(meta.storageKey);
        await this.deleteByKey(meta.storageKey).catch(() => undefined);
        this.indexById.delete(id);
        removed += 1;
      }
    }
    if (typeof this.backend.listKeys === "function") {
      const keys = await this.backend
        .listKeys(`${userId}/${browserSessionId}`)
        .catch(() => [] as string[]);
      for (const key of keys) {
        if (key.endsWith(".meta.json")) {
          const storageKey = key.slice(0, -".meta.json".length);
          if (!seenKeys.has(storageKey)) {
            await this.deleteByKey(storageKey).catch(() => undefined);
            removed += 1;
          }
        }
      }
    }
    return removed;
  }

  async purgeExpired(nowMs = Date.now()): Promise<number> {
    let purged = 0;
    const checkedKeys = new Set<string>();
    for (const [id, meta] of this.indexById.entries()) {
      checkedKeys.add(meta.storageKey);
      if (meta.expiresAtMs <= nowMs) {
        await this.deleteByKey(meta.storageKey).catch(() => undefined);
        this.indexById.delete(id);
        purged += 1;
      }
    }
    if (typeof this.backend.listKeys === "function") {
      const allKeys = await this.backend.listKeys().catch(() => [] as string[]);
      for (const key of allKeys) {
        if (!key.endsWith(".meta.json")) continue;
        const meta = await this.readMetaSidecar(key);
        if (!meta || checkedKeys.has(meta.storageKey)) continue;
        if (meta.expiresAtMs <= nowMs) {
          await this.deleteByKey(meta.storageKey).catch(() => undefined);
          this.indexById.delete(meta.screenshotId);
          purged += 1;
        }
      }
    }
    return purged;
  }
}

export const defaultDurableBrowserArtifactStore = new DurableBrowserArtifactStore();
