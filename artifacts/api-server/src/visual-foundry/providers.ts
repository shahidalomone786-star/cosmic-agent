import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { and, db, eq, visualAssetMetadataTable } from "@workspace/db";
import {
  assertSafeFoundryTargetPath,
  buildLicenseSnapshot,
  foundrySafeHttpsGet,
  MAX_REGISTRY_ITEM_BYTES,
  sanitizeSvgContent,
  sha256Hex,
  validateLottieJson,
} from "./security";
import type {
  AssetDependencySpec,
  AssetDownloadReference,
  LicenseSnapshot,
  NormalizedVisualAsset,
  ProviderSearchQuery,
  ProviderSearchResult,
  ProviderStatusInfo,
  VisualAssetType,
  VisualCategoryId,
  VisualProviderAdapter,
} from "./types";

function nowIso(): string {
  return new Date().toISOString();
}

function slugify(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "asset"
  );
}

function toPascalCase(input: string): string {
  return input
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join("");
}

// ============================================================================
// A. Iconify Provider Adapter (Official Iconify API)
// ============================================================================

interface IconifyCollectionMeta {
  name?: string;
  total?: number;
  author?: { name?: string; url?: string };
  license?: { title?: string; spdx?: string; url?: string };
  category?: string;
  palette?: boolean;
}

export class IconifyProviderAdapter implements VisualProviderAdapter {
  readonly providerId = "iconify";
  readonly name = "Iconify";
  readonly kind = "external_api" as const;
  readonly supportedTypes: VisualAssetType[] = ["icon"];
  readonly enabled = true;
  readonly baseUrl = "https://api.iconify.design";
  readonly policyNotes =
    "Official Iconify public API. Respects per-collection SPDX licenses & attribution requirements.";

  private collectionsCache: { at: number; map: Record<string, IconifyCollectionMeta> } | null = null;
  private lastStatus: "healthy" | "degraded" | "rate_limited" | "unavailable" = "healthy";
  private lastCheckedAt = nowIso();

  private async getCollectionsMap(): Promise<Record<string, IconifyCollectionMeta>> {
    if (this.collectionsCache && Date.now() - this.collectionsCache.at < 15 * 60_000) {
      return this.collectionsCache.map;
    }
    try {
      const res = await foundrySafeHttpsGet("https://api.iconify.design/collections");
      if (res.statusCode === 200) {
        const map = JSON.parse(res.body.toString("utf8")) as Record<string, IconifyCollectionMeta>;
        this.collectionsCache = { at: Date.now(), map };
        return map;
      }
    } catch {
      // Fallback to inline collections returned per search call
    }
    return this.collectionsCache?.map ?? {};
  }

  private normalizeCollectionLicense(colMeta?: IconifyCollectionMeta): {
    license_id: string;
    license_url: string | null;
    attribution_required: boolean | null;
    commercial_use: boolean | null;
    modification_allowed: boolean | null;
    redistribution_allowed: boolean | null;
  } {
    const spdx = colMeta?.license?.spdx?.trim() || "";
    const title = colMeta?.license?.title?.trim() || "";
    const licenseId = spdx || title || "unknown";
    const lower = licenseId.toLowerCase();

    if (!licenseId || lower === "unknown") {
      return {
        license_id: "unknown",
        license_url: colMeta?.license?.url ?? null,
        attribution_required: true,
        commercial_use: null,
        modification_allowed: null,
        redistribution_allowed: null,
      };
    }

    const isNc = /\bnc\b/i.test(lower);
    const isNd = /\bnd\b/i.test(lower);
    const isCc0 = lower.startsWith("cc0") || lower.includes("public domain");
    const isPermissive =
      lower === "mit" ||
      lower === "isc" ||
      lower === "apache-2.0" ||
      lower.startsWith("bsd") ||
      lower.startsWith("cc-by");

    return {
      license_id: licenseId,
      license_url: colMeta?.license?.url ?? null,
      attribution_required: isCc0 ? false : true,
      commercial_use: isNc ? false : isPermissive || isCc0 ? true : null,
      modification_allowed: isNd ? false : isPermissive || isCc0 ? true : null,
      redistribution_allowed: isPermissive || isCc0 ? true : null,
    };
  }

  private resolveIconBody(
    data: {
      icons?: Record<string, { body?: string; width?: number; height?: number }>;
      aliases?: Record<string, { parent?: string }>;
      width?: number;
      height?: number;
    },
    iconName: string,
  ): { body: string; width: number; height: number } | null {
    const direct = data.icons?.[iconName];
    if (direct?.body) {
      return {
        body: direct.body,
        width: direct.width ?? data.width ?? 24,
        height: direct.height ?? data.height ?? 24,
      };
    }
    const parentName = data.aliases?.[iconName]?.parent;
    if (parentName) {
      const parentIcon = data.icons?.[parentName];
      if (parentIcon?.body) {
        return {
          body: parentIcon.body,
          width: parentIcon.width ?? data.width ?? 24,
          height: parentIcon.height ?? data.height ?? 24,
        };
      }
    }
    return null;
  }

  private async fetchSingleSvg(
    prefix: string,
    iconName: string,
  ): Promise<{ svg: string; width: number; height: number } | null> {
    const url = `https://api.iconify.design/${encodeURIComponent(prefix)}.json?icons=${encodeURIComponent(iconName)}`;
    const res = await foundrySafeHttpsGet(url);
    if (res.statusCode !== 200) return null;
    const data = JSON.parse(res.body.toString("utf8")) as {
      icons?: Record<string, { body?: string; width?: number; height?: number }>;
      aliases?: Record<string, { parent?: string }>;
      width?: number;
      height?: number;
    };
    const iconData = this.resolveIconBody(data, iconName);
    if (!iconData) return null;
    const { width, height, body } = iconData;
    const rawSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" fill="none">${body}</svg>`;
    const sanitized = sanitizeSvgContent(rawSvg);
    if (!sanitized.ok) return null;
    return { svg: sanitized.sanitized, width, height };
  }

  private buildNormalizedIcon(
    fullId: string,
    colMeta: IconifyCollectionMeta | undefined,
    svgInfo?: { svg: string; width: number; height: number } | null,
  ): NormalizedVisualAsset {
    const [prefix, name] = fullId.split(":");
    const lic = this.normalizeCollectionLicense(colMeta);
    const ts = nowIso();
    const cleanSvg = svgInfo?.svg ?? null;
    return {
      asset_id: `iconify:${fullId}`,
      provider_id: "iconify",
      provider_asset_id: fullId,
      title: `${name || fullId} (${colMeta?.name || prefix})`,
      description: `${colMeta?.name || prefix} vector icon '${name}' via Iconify.`,
      asset_type: "icon",
      category: "icons",
      tags: [prefix, ...(name ? name.split("-") : []), colMeta?.category?.toLowerCase() ?? ""].filter(
        Boolean,
      ),
      preview_url: `https://api.iconify.design/${encodeURIComponent(prefix)}/${encodeURIComponent(name)}.svg`,
      preview_svg: cleanSvg,
      source_url: `https://icon-sets.iconify.design/${encodeURIComponent(prefix)}/${encodeURIComponent(name)}/`,
      download_reference: `https://api.iconify.design/${encodeURIComponent(prefix)}.json?icons=${encodeURIComponent(name)}`,
      format: "svg",
      dimensions: svgInfo ? { width: svgInfo.width, height: svgInfo.height } : { width: 24, height: 24 },
      framework_compatibility: ["react", "nextjs", "vite", "html", "vue", "svelte"],
      dependencies: [],
      version: null,
      creator: colMeta?.author?.name?.trim() || `${prefix} authors`,
      license_id: lic.license_id,
      license_url: lic.license_url,
      attribution_required: lic.attribution_required,
      commercial_use: lic.commercial_use,
      modification_allowed: lic.modification_allowed,
      redistribution_allowed: lic.redistribution_allowed,
      license_verified_at: lic.license_id !== "unknown" ? ts : null,
      integrity_hash: cleanSvg ? sha256Hex(cleanSvg) : null,
      metadata_updated_at: ts,
    };
  }

  async search(query: string, filters?: Partial<ProviderSearchQuery>): Promise<ProviderSearchResult> {
    this.lastCheckedAt = nowIso();
    const limit = Math.max(1, Math.min(48, filters?.limit ?? 16));
    const q = (query || "arrow").trim() || "arrow";

    try {
      const url = `https://api.iconify.design/search?query=${encodeURIComponent(q)}&limit=${limit}`;
      const res = await foundrySafeHttpsGet(url);
      if (res.statusCode === 429) {
        this.lastStatus = "rate_limited";
        return {
          provider_id: this.providerId,
          items: [],
          status: "rate_limited",
          error: "Iconify API rate limit reached (429).",
        };
      }
      if (res.statusCode !== 200) {
        this.lastStatus = "degraded";
        return {
          provider_id: this.providerId,
          items: [],
          status: "error",
          error: `Iconify API returned HTTP ${res.statusCode}.`,
        };
      }

      const payload = JSON.parse(res.body.toString("utf8")) as {
        icons?: string[];
        total?: number;
        collections?: Record<string, IconifyCollectionMeta>;
      };

      const collectionsMap = {
        ...(await this.getCollectionsMap()),
        ...(payload.collections ?? {}),
      };

      const iconIds = Array.isArray(payload.icons) ? payload.icons.slice(0, limit) : [];

      // Batch fetch SVG payloads per prefix for live grid previews
      const byPrefix = new Map<string, string[]>();
      for (const id of iconIds) {
        const [prefix, name] = id.split(":");
        if (!prefix || !name) continue;
        const arr = byPrefix.get(prefix) ?? [];
        arr.push(name);
        byPrefix.set(prefix, arr);
      }

      const svgLookup = new Map<string, { svg: string; width: number; height: number }>();
      await Promise.all(
        [...byPrefix.entries()].slice(0, 6).map(async ([prefix, names]) => {
          try {
            const batchUrl = `https://api.iconify.design/${encodeURIComponent(prefix)}.json?icons=${encodeURIComponent(names.slice(0, 20).join(","))}`;
            const batchRes = await foundrySafeHttpsGet(batchUrl);
            if (batchRes.statusCode !== 200) return;
            const data = JSON.parse(batchRes.body.toString("utf8")) as {
              icons?: Record<string, { body?: string; width?: number; height?: number }>;
              aliases?: Record<string, { parent?: string }>;
              width?: number;
              height?: number;
            };
            for (const name of names) {
              const entry = this.resolveIconBody(data, name);
              if (!entry) continue;
              const { width, height, body } = entry;
              const rawSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" fill="none">${body}</svg>`;
              const clean = sanitizeSvgContent(rawSvg);
              if (clean.ok) {
                svgLookup.set(`${prefix}:${name}`, { svg: clean.sanitized, width, height });
              }
            }
          } catch {
            // Non-fatal: item still includes preview_url
          }
        }),
      );

      this.lastStatus = "healthy";
      const items = iconIds
        .map((id) => {
          const [prefix] = id.split(":");
          return this.buildNormalizedIcon(id, collectionsMap[prefix], svgLookup.get(id));
        })
        .filter((item) => {
          if (filters?.license_policy === "commercial_safe" && item.commercial_use !== true) return false;
          if (filters?.license_policy === "no_attribution" && item.attribution_required !== false) return false;
          if (filters?.license_policy === "modifiable" && item.modification_allowed !== true) return false;
          return true;
        });

      return {
        provider_id: this.providerId,
        items,
        status: "ok",
        total_hint: payload.total ?? items.length,
      };
    } catch (err) {
      this.lastStatus = "unavailable";
      return {
        provider_id: this.providerId,
        items: [],
        status: "error",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async getAsset(providerAssetId: string): Promise<NormalizedVisualAsset | null> {
    const cleanId = providerAssetId.replace(/^iconify:/, "");
    const [prefix, name] = cleanId.split(":");
    if (!prefix || !name) return null;
    const [collectionsMap, svgInfo] = await Promise.all([
      this.getCollectionsMap(),
      this.fetchSingleSvg(prefix, name),
    ]);
    if (!svgInfo) return null;
    return this.buildNormalizedIcon(`${prefix}:${name}`, collectionsMap[prefix], svgInfo);
  }

  async getLicense(providerAssetId: string): Promise<LicenseSnapshot | null> {
    const asset = await this.getAsset(providerAssetId);
    return asset ? buildLicenseSnapshot(asset) : null;
  }

  async getDownloadReference(providerAssetId: string): Promise<AssetDownloadReference | null> {
    const cleanId = providerAssetId.replace(/^iconify:/, "");
    const [prefix, name] = cleanId.split(":");
    if (!prefix || !name) return null;
    const svgInfo = await this.fetchSingleSvg(prefix, name);
    if (!svgInfo) return null;
    const fileSlug = `${slugify(prefix)}-${slugify(name)}.svg`;
    const suggestedPath = assertSafeFoundryTargetPath(`src/assets/icons/${fileSlug}`);
    return {
      asset_id: `iconify:${cleanId}`,
      format: "svg",
      mime_type: "image/svg+xml",
      files: [
        {
          suggested_path: suggestedPath,
          content: `${svgInfo.svg}\n`,
          mime_type: "image/svg+xml",
          is_binary: false,
        },
      ],
      dependencies: [],
      integrity_hash: sha256Hex(svgInfo.svg),
      usage_snippet: `import iconUrl from "@/assets/icons/${fileSlug}";`,
    };
  }

  async getProviderStatus(): Promise<ProviderStatusInfo> {
    return {
      provider_id: this.providerId,
      name: this.name,
      kind: this.kind,
      enabled: this.enabled,
      status: this.lastStatus,
      supported_types: this.supportedTypes,
      base_url: this.baseUrl,
      policy_notes: this.policyNotes,
      last_checked_at: this.lastCheckedAt,
    };
  }
}

// ============================================================================
// B. shadcn-compatible Registry Adapter (Manually Approved Registries Only)
// ============================================================================

interface ShadcnRegistryIndexEntry {
  name: string;
  type?: string;
  description?: string;
  dependencies?: string[];
  registryDependencies?: string[];
  files?: Array<{ path?: string; type?: string }>;
  meta?: Record<string, unknown>;
}

interface ShadcnRegistryItemResponse {
  name: string;
  type?: string;
  description?: string;
  dependencies?: string[];
  devDependencies?: string[];
  registryDependencies?: string[];
  envVars?: Record<string, string>;
  files?: Array<{ path?: string; type?: string; content?: string; target?: string }>;
}

export class ShadcnRegistryAdapter implements VisualProviderAdapter {
  readonly providerId = "shadcn_registry";
  readonly name = "shadcn/ui Registry";
  readonly kind = "registry" as const;
  readonly supportedTypes: VisualAssetType[] = ["ui_component", "section"];
  readonly enabled = true;
  readonly baseUrl = "https://ui.shadcn.com/r";
  readonly policyNotes =
    "Approved shadcn-compatible registry (ui.shadcn.com). Inspects files, dependencies, envVars, and registry references before install.";

  private indexCache: { at: number; items: ShadcnRegistryIndexEntry[] } | null = null;
  private lastStatus: "healthy" | "degraded" | "rate_limited" | "unavailable" = "healthy";
  private lastCheckedAt = nowIso();

  private async fetchIndex(): Promise<ShadcnRegistryIndexEntry[]> {
    if (this.indexCache && Date.now() - this.indexCache.at < 15 * 60_000) {
      return this.indexCache.items;
    }
    const res = await foundrySafeHttpsGet("https://ui.shadcn.com/r/index.json", {
      maxBytes: MAX_REGISTRY_ITEM_BYTES * 2,
    });
    if (res.statusCode !== 200) {
      throw new Error(`shadcn registry index returned HTTP ${res.statusCode}.`);
    }
    const items = JSON.parse(res.body.toString("utf8")) as ShadcnRegistryIndexEntry[];
    if (!Array.isArray(items)) throw new Error("shadcn registry index payload is not an array.");
    this.indexCache = { at: Date.now(), items };
    return items;
  }

  private async fetchItemJson(name: string): Promise<ShadcnRegistryItemResponse | null> {
    const clean = slugify(name);
    for (const candidateUrl of [
      `https://ui.shadcn.com/r/styles/new-york-v4/${encodeURIComponent(clean)}.json`,
      `https://ui.shadcn.com/r/${encodeURIComponent(clean)}.json`,
    ]) {
      try {
        const res = await foundrySafeHttpsGet(candidateUrl, { maxBytes: MAX_REGISTRY_ITEM_BYTES });
        if (res.statusCode === 200) {
          const parsed = JSON.parse(res.body.toString("utf8")) as ShadcnRegistryItemResponse;
          if (parsed && typeof parsed === "object" && parsed.name) {
            // Inspect external registry references to block unapproved remote registry URLs
            for (const dep of parsed.registryDependencies ?? []) {
              if (/^https?:\/\//i.test(dep)) {
                const urlObj = new URL(dep);
                if (urlObj.hostname !== "ui.shadcn.com") {
                  throw new Error(`Blocked unapproved external registry reference: ${dep}`);
                }
              }
            }
            return parsed;
          }
        }
      } catch (err) {
        if (err instanceof Error && /Blocked unapproved external/i.test(err.message)) {
          throw err;
        }
      }
    }
    return null;
  }

  private mapAssetType(regType?: string): { assetType: VisualAssetType; category: VisualCategoryId } {
    if (regType?.includes("block")) return { assetType: "section", category: "sections" };
    return { assetType: "ui_component", category: "components" };
  }

  private normalizeEntry(
    entry: ShadcnRegistryIndexEntry | ShadcnRegistryItemResponse,
    integrityHash: string | null = null,
  ): NormalizedVisualAsset {
    const mapped = this.mapAssetType(entry.type);
    const cleanDeps = (entry.dependencies ?? []).filter(
      (d) => d && d !== "cn" && /^[a-z0-9@._/-]+$/i.test(d),
    );
    const ts = nowIso();
    return {
      asset_id: `shadcn_registry:${entry.name}`,
      provider_id: this.providerId,
      provider_asset_id: entry.name,
      title: toPascalCase(entry.name),
      description:
        entry.description?.trim() ||
        `Accessible ${mapped.assetType.replace("_", " ")} '${entry.name}' from ui.shadcn.com registry.`,
      asset_type: mapped.assetType,
      category: mapped.category,
      tags: ["shadcn", "tailwind", "radix-ui", ...(entry.name.split("-"))].filter(Boolean),
      preview_url: null,
      source_url: `https://ui.shadcn.com/docs/components/${encodeURIComponent(entry.name)}`,
      download_reference: `https://ui.shadcn.com/r/styles/new-york-v4/${encodeURIComponent(entry.name)}.json`,
      format: "tsx",
      dimensions: null,
      framework_compatibility: ["react", "nextjs", "vite"],
      dependencies: cleanDeps,
      version: "new-york-v4",
      creator: "shadcn (ui.shadcn.com)",
      license_id: "MIT",
      license_url: "https://github.com/shadcn-ui/ui/blob/main/LICENSE.md",
      attribution_required: true,
      commercial_use: true,
      modification_allowed: true,
      redistribution_allowed: true,
      license_verified_at: ts,
      integrity_hash: integrityHash,
      metadata_updated_at: ts,
    };
  }

  async search(query: string, filters?: Partial<ProviderSearchQuery>): Promise<ProviderSearchResult> {
    this.lastCheckedAt = nowIso();
    const limit = Math.max(1, Math.min(48, filters?.limit ?? 12));
    const q = query.trim().toLowerCase();

    try {
      const entries = await this.fetchIndex();
      this.lastStatus = "healthy";
      let filtered = entries;
      if (q) {
        filtered = entries.filter(
          (e) =>
            e.name.toLowerCase().includes(q) ||
            (e.description ?? "").toLowerCase().includes(q) ||
            (e.type ?? "").toLowerCase().includes(q),
        );
        // Prefer exact prefix matches first
        filtered.sort((a, b) => {
          const aExact = a.name.toLowerCase() === q ? 0 : a.name.toLowerCase().startsWith(q) ? 1 : 2;
          const bExact = b.name.toLowerCase() === q ? 0 : b.name.toLowerCase().startsWith(q) ? 1 : 2;
          return aExact - bExact || a.name.localeCompare(b.name);
        });
      }

      const items = filtered
        .slice(0, limit)
        .map((e) => this.normalizeEntry(e))
        .filter((item) => {
          if (filters?.license_policy === "no_attribution") return false;
          return true;
        });

      return {
        provider_id: this.providerId,
        items,
        status: "ok",
        total_hint: filtered.length,
      };
    } catch (err) {
      this.lastStatus = "unavailable";
      return {
        provider_id: this.providerId,
        items: [],
        status: "error",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async getAsset(providerAssetId: string): Promise<NormalizedVisualAsset | null> {
    const clean = providerAssetId.replace(/^shadcn_registry:/, "");
    const item = await this.fetchItemJson(clean);
    if (!item) return null;
    const contentDigest = sha256Hex(JSON.stringify(item.files ?? []));
    return this.normalizeEntry(item, contentDigest);
  }

  async getLicense(providerAssetId: string): Promise<LicenseSnapshot | null> {
    const asset = await this.getAsset(providerAssetId);
    return asset ? buildLicenseSnapshot(asset) : null;
  }

  async getDownloadReference(providerAssetId: string): Promise<AssetDownloadReference | null> {
    const clean = providerAssetId.replace(/^shadcn_registry:/, "");
    const item = await this.fetchItemJson(clean);
    if (!item || !Array.isArray(item.files) || item.files.length === 0) return null;

    const files = item.files
      .filter((f) => typeof f.content === "string" && typeof f.path === "string")
      .map((f) => {
        const rawPath = String(f.target || f.path)
          .replace(/^registry\/new-york-v4\//, "components/")
          .replace(/^registry\/default\//, "components/");
        const rel = rawPath.startsWith("src/") ? rawPath : `src/${rawPath}`;
        const safePath = assertSafeFoundryTargetPath(rel);
        const rewrittenContent = (f.content ?? "")
          .replace(/@\/registry\/[^/]+\/ui\//g, "@/components/ui/")
          .replace(/@\/registry\/[^/]+\/lib\//g, "@/lib/");
        return {
          suggested_path: safePath,
          content: rewrittenContent,
          mime_type: "text/typescript",
          is_binary: false,
        };
      });

    if (files.length === 0) return null;

    const deps: AssetDependencySpec[] = (item.dependencies ?? [])
      .filter((d) => d && d !== "cn" && /^[a-z0-9@._/-]+$/i.test(d))
      .map((name) => ({
        name,
        version: "latest",
      }));

    const combinedHash = sha256Hex(files.map((f) => `${f.suggested_path}:${f.content ?? ""}`).join("\n"));

    return {
      asset_id: `shadcn_registry:${item.name}`,
      format: "tsx",
      mime_type: "text/typescript",
      files,
      dependencies: deps,
      env_vars: item.envVars ? Object.keys(item.envVars) : undefined,
      integrity_hash: combinedHash,
      usage_snippet: `import { ${toPascalCase(item.name)} } from "@/components/ui/${slugify(item.name)}";`,
    };
  }

  async getProviderStatus(): Promise<ProviderStatusInfo> {
    return {
      provider_id: this.providerId,
      name: this.name,
      kind: this.kind,
      enabled: this.enabled,
      status: this.lastStatus,
      supported_types: this.supportedTypes,
      base_url: this.baseUrl,
      policy_notes: this.policyNotes,
      last_checked_at: this.lastCheckedAt,
    };
  }
}

// ============================================================================
// C. Openverse Provider Adapter (Official API, Commercial & Attribution Filters)
// ============================================================================

interface OpenverseResultItem {
  id: string;
  title?: string;
  url?: string;
  thumbnail?: string;
  foreign_landing_url?: string;
  license?: string;
  license_version?: string;
  license_url?: string;
  creator?: string;
  creator_url?: string;
  width?: number;
  height?: number;
  attribution?: string;
  tags?: Array<{ name?: string }>;
  source?: string;
}

export class OpenverseProviderAdapter implements VisualProviderAdapter {
  readonly providerId = "openverse";
  readonly name = "Openverse";
  readonly kind = "external_api" as const;
  readonly supportedTypes: VisualAssetType[] = ["illustration", "background", "image"];
  readonly enabled = true;
  readonly baseUrl = "https://api.openverse.org/v1";
  readonly policyNotes =
    "Official Openverse API. Preserves Creative Commons creator attribution & commercial/modification flags.";

  private lastStatus: "healthy" | "degraded" | "rate_limited" | "unavailable" = "healthy";
  private lastCheckedAt = nowIso();
  private cache = new Map<string, NormalizedVisualAsset>();

  private mapOpenverseLicense(
    rawLic?: string,
    version?: string,
    licUrl?: string,
  ): {
    license_id: string;
    license_url: string | null;
    attribution_required: boolean | null;
    commercial_use: boolean | null;
    modification_allowed: boolean | null;
    redistribution_allowed: boolean | null;
  } {
    const clean = (rawLic || "").trim().toLowerCase();
    const ver = (version || "4.0").trim();
    if (!clean) {
      return {
        license_id: "unknown",
        license_url: licUrl ?? null,
        attribution_required: true,
        commercial_use: null,
        modification_allowed: null,
        redistribution_allowed: null,
      };
    }
    if (clean === "cc0") {
      return {
        license_id: "CC0-1.0",
        license_url: licUrl ?? "https://creativecommons.org/publicdomain/zero/1.0/",
        attribution_required: false,
        commercial_use: true,
        modification_allowed: true,
        redistribution_allowed: true,
      };
    }
    if (clean === "pdm") {
      return {
        license_id: "PDM-1.0",
        license_url: licUrl ?? "https://creativecommons.org/publicdomain/mark/1.0/",
        attribution_required: false,
        commercial_use: true,
        modification_allowed: true,
        redistribution_allowed: true,
      };
    }

    const spdx = `CC-${clean.toUpperCase()}-${ver}`;
    const isNc = clean.includes("nc");
    const isNd = clean.includes("nd");
    return {
      license_id: spdx,
      license_url: licUrl ?? `https://creativecommons.org/licenses/${clean}/${ver}/`,
      attribution_required: true,
      commercial_use: !isNc,
      modification_allowed: !isNd,
      redistribution_allowed: true,
    };
  }

  private normalizeItem(item: OpenverseResultItem): NormalizedVisualAsset {
    const lic = this.mapOpenverseLicense(item.license, item.license_version, item.license_url);
    const ts = nowIso();
    const tags = (item.tags ?? [])
      .map((t) => t.name?.trim().toLowerCase())
      .filter((t): t is string => Boolean(t));
    const isIllustration = tags.some((t) => t.includes("illustration") || t.includes("vector"));
    const assetType: VisualAssetType = isIllustration ? "illustration" : "image";
    const normalized: NormalizedVisualAsset = {
      asset_id: `openverse:${item.id}`,
      provider_id: this.providerId,
      provider_asset_id: item.id,
      title: item.title?.trim() || `Openverse image ${item.id.slice(0, 8)}`,
      description: item.attribution?.trim() || `Creative Commons media via Openverse (${item.source || "openverse"}).`,
      asset_type: assetType,
      category: isIllustration ? "illustrations" : "backgrounds",
      tags: tags.slice(0, 12),
      preview_url: item.thumbnail || item.url || null,
      source_url: item.foreign_landing_url || item.url || `https://openverse.org/image/${item.id}`,
      download_reference: item.url || item.thumbnail || null,
      format: "image",
      dimensions:
        typeof item.width === "number" && typeof item.height === "number"
          ? { width: item.width, height: item.height }
          : null,
      framework_compatibility: ["react", "nextjs", "vite", "html"],
      dependencies: [],
      version: null,
      creator: item.creator?.trim() || "Unknown creator",
      license_id: lic.license_id,
      license_url: lic.license_url,
      attribution_required: lic.attribution_required,
      commercial_use: lic.commercial_use,
      modification_allowed: lic.modification_allowed,
      redistribution_allowed: lic.redistribution_allowed,
      license_verified_at: lic.license_id !== "unknown" ? ts : null,
      integrity_hash: sha256Hex(`${item.id}:${item.url ?? ""}`),
      metadata_updated_at: ts,
    };
    this.cache.set(item.id, normalized);
    return normalized;
  }

  async search(query: string, filters?: Partial<ProviderSearchQuery>): Promise<ProviderSearchResult> {
    this.lastCheckedAt = nowIso();
    const limit = Math.max(1, Math.min(20, filters?.limit ?? 8));
    const page = Math.max(1, filters?.page ?? 1);
    const q = (query || "abstract texture").trim() || "abstract texture";

    try {
      const params = new URLSearchParams({
        q,
        page_size: String(limit),
        page: String(page),
      });
      if (filters?.license_policy === "commercial_safe") {
        params.set("license_type", "commercial");
      } else if (filters?.license_policy === "modifiable") {
        params.set("license_type", "commercial,modification");
      } else if (filters?.license_policy === "no_attribution") {
        params.set("license", "cc0,pdm");
      }

      const res = await foundrySafeHttpsGet(`https://api.openverse.org/v1/images/?${params.toString()}`);
      if (res.statusCode === 429) {
        this.lastStatus = "rate_limited";
        return {
          provider_id: this.providerId,
          items: [],
          status: "rate_limited",
          error: "Openverse API rate limit reached (429).",
        };
      }
      if (res.statusCode !== 200) {
        this.lastStatus = "degraded";
        return {
          provider_id: this.providerId,
          items: [],
          status: "error",
          error: `Openverse API returned HTTP ${res.statusCode}.`,
        };
      }

      const data = JSON.parse(res.body.toString("utf8")) as {
        results?: OpenverseResultItem[];
        result_count?: number;
      };
      this.lastStatus = "healthy";
      const items = (data.results ?? []).map((item) => this.normalizeItem(item));
      return {
        provider_id: this.providerId,
        items,
        status: "ok",
        total_hint: data.result_count ?? items.length,
      };
    } catch (err) {
      this.lastStatus = "unavailable";
      return {
        provider_id: this.providerId,
        items: [],
        status: "error",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async getAsset(providerAssetId: string): Promise<NormalizedVisualAsset | null> {
    const clean = providerAssetId.replace(/^openverse:/, "");
    const cached = this.cache.get(clean);
    if (cached) return cached;
    try {
      const res = await foundrySafeHttpsGet(`https://api.openverse.org/v1/images/${encodeURIComponent(clean)}/`);
      if (res.statusCode !== 200) return null;
      const item = JSON.parse(res.body.toString("utf8")) as OpenverseResultItem;
      if (!item?.id) return null;
      return this.normalizeItem(item);
    } catch {
      return null;
    }
  }

  async getLicense(providerAssetId: string): Promise<LicenseSnapshot | null> {
    const asset = await this.getAsset(providerAssetId);
    return asset ? buildLicenseSnapshot(asset) : null;
  }

  async getDownloadReference(providerAssetId: string): Promise<AssetDownloadReference | null> {
    const asset = await this.getAsset(providerAssetId);
    if (!asset) return null;
    const slug = slugify(asset.title).slice(0, 48);
    const metaPath = assertSafeFoundryTargetPath(`src/assets/media/${slug}.asset.json`);
    const metaDoc = JSON.stringify(
      {
        asset_id: asset.asset_id,
        title: asset.title,
        creator: asset.creator,
        license_id: asset.license_id,
        license_url: asset.license_url,
        attribution_required: asset.attribution_required,
        source_url: asset.source_url,
        media_url: asset.download_reference,
      },
      null,
      2,
    );
    return {
      asset_id: asset.asset_id,
      format: "json",
      mime_type: "application/json",
      files: [
        {
          suggested_path: metaPath,
          content: `${metaDoc}\n`,
          mime_type: "application/json",
          is_binary: false,
        },
      ],
      dependencies: [],
      integrity_hash: sha256Hex(metaDoc),
      usage_snippet: `// Attribution: ${asset.title} by ${asset.creator} (${asset.license_id})`,
    };
  }

  async getProviderStatus(): Promise<ProviderStatusInfo> {
    return {
      provider_id: this.providerId,
      name: this.name,
      kind: this.kind,
      enabled: this.enabled,
      status: this.lastStatus,
      supported_types: this.supportedTypes,
      base_url: this.baseUrl,
      policy_notes: this.policyNotes,
      last_checked_at: this.lastCheckedAt,
    };
  }
}

// ============================================================================
// D. Google Fonts Provider Adapter (Live Google Fonts Metadata + CSS2)
// ============================================================================

interface GoogleFontsMetadataEntry {
  family: string;
  displayName?: string;
  category?: string;
  subsets?: string[];
  fonts?: Record<string, unknown>;
  designers?: string[];
  popularity?: number;
  lastModified?: string;
  isOpenSource?: boolean;
  isBrandFont?: boolean;
}

const APACHE_GOOGLE_FONT_FAMILIES = new Set([
  "Roboto",
  "Roboto Condensed",
  "Roboto Slab",
  "Open Sans",
  "Arimo",
  "Tinos",
  "Cousine",
  "Droid Sans",
  "Droid Serif",
  "Droid Sans Mono",
  "Syncopate",
  "Yellowtail",
  "Satisfy",
  "Coming Soon",
  "Crafty Girls",
  "Crushed",
  "Fontdiner Swanky",
  "Homemade Apple",
  "Irish Grover",
  "Jolly Lodger",
  "Kranky",
  "Mountains of Christmas",
  "Permanent Marker",
  "Rancho",
  "Redressed",
  "Rock Salt",
  "Slackey",
  "Smokum",
  "Special Elite",
  "Sunshiney",
  "Walter Turncoat",
]);

export class GoogleFontsProviderAdapter implements VisualProviderAdapter {
  readonly providerId = "google_fonts";
  readonly name = "Google Fonts";
  readonly kind = "external_api" as const;
  readonly supportedTypes: VisualAssetType[] = ["font"];
  readonly enabled = true;
  readonly baseUrl = "https://fonts.google.com";
  readonly policyNotes =
    "Official Google Fonts metadata & CSS2 delivery. Preserves OFL-1.1 / Apache-2.0 / UFL-1.0 family licenses.";

  private catalogCache: { at: number; items: GoogleFontsMetadataEntry[] } | null = null;
  private lastStatus: "healthy" | "degraded" | "rate_limited" | "unavailable" = "healthy";
  private lastCheckedAt = nowIso();

  private async fetchCatalog(): Promise<GoogleFontsMetadataEntry[]> {
    if (this.catalogCache && Date.now() - this.catalogCache.at < 30 * 60_000) {
      return this.catalogCache.items;
    }
    const res = await foundrySafeHttpsGet("https://fonts.google.com/metadata/fonts", {
      maxBytes: 4 * 1024 * 1024,
    });
    if (res.statusCode !== 200) {
      throw new Error(`Google Fonts metadata returned HTTP ${res.statusCode}.`);
    }
    const rawText = res.body.toString("utf8").replace(/^\)\]\}'\s*\n/, "");
    const parsed = JSON.parse(rawText) as { familyMetadataList?: GoogleFontsMetadataEntry[] };
    const list = Array.isArray(parsed.familyMetadataList) ? parsed.familyMetadataList : [];
    this.catalogCache = { at: Date.now(), items: list };
    return list;
  }

  private resolveFontLicense(entry: GoogleFontsMetadataEntry): {
    license_id: string;
    license_url: string | null;
    commercial_use: boolean | null;
  } {
    if (entry.isOpenSource === false || entry.isBrandFont === true) {
      return {
        license_id: "unknown",
        license_url: null,
        commercial_use: null,
      };
    }
    if (APACHE_GOOGLE_FONT_FAMILIES.has(entry.family)) {
      return {
        license_id: "Apache-2.0",
        license_url: "https://www.apache.org/licenses/LICENSE-2.0",
        commercial_use: true,
      };
    }
    if (entry.family.startsWith("Ubuntu")) {
      return {
        license_id: "UFL-1.0",
        license_url: "https://ubuntu.com/legal/font-licence",
        commercial_use: true,
      };
    }
    return {
      license_id: "OFL-1.1",
      license_url: "https://scripts.sil.org/OFL",
      commercial_use: true,
    };
  }

  private normalizeFont(entry: GoogleFontsMetadataEntry): NormalizedVisualAsset {
    const lic = this.resolveFontLicense(entry);
    const familyEncoded = entry.family.trim().replace(/\s+/g, "+");
    const cssUrl = `https://fonts.googleapis.com/css2?family=${familyEncoded}:wght@400;500;600;700&display=swap`;
    const ts = nowIso();
    return {
      asset_id: `google_fonts:${slugify(entry.family)}`,
      provider_id: this.providerId,
      provider_asset_id: slugify(entry.family),
      title: entry.displayName || entry.family,
      description: `${entry.category || "Sans Serif"} font family by ${entry.designers?.join(", ") || "Google Fonts"}. Subsets: ${(entry.subsets ?? []).slice(0, 5).join(", ")}.`,
      asset_type: "font",
      category: "typography",
      tags: [
        (entry.category || "sans").toLowerCase(),
        ...(entry.subsets ?? []).slice(0, 4),
      ].filter(Boolean),
      preview_url: null,
      source_url: `https://fonts.google.com/specimen/${familyEncoded}`,
      download_reference: cssUrl,
      format: "css2",
      dimensions: null,
      framework_compatibility: ["react", "nextjs", "vite", "html"],
      dependencies: [],
      version: entry.lastModified ?? null,
      creator: entry.designers?.join(", ") || "Google Fonts Contributors",
      license_id: lic.license_id,
      license_url: lic.license_url,
      attribution_required: false,
      commercial_use: lic.commercial_use,
      modification_allowed: lic.license_id !== "unknown",
      redistribution_allowed: lic.license_id !== "unknown",
      license_verified_at: lic.license_id !== "unknown" ? ts : null,
      integrity_hash: sha256Hex(cssUrl),
      metadata_updated_at: ts,
    };
  }

  async search(query: string, filters?: Partial<ProviderSearchQuery>): Promise<ProviderSearchResult> {
    this.lastCheckedAt = nowIso();
    const limit = Math.max(1, Math.min(48, filters?.limit ?? 12));
    const q = query.trim().toLowerCase();

    try {
      const catalog = await this.fetchCatalog();
      this.lastStatus = "healthy";

      let matches = catalog;
      if (q) {
        matches = catalog.filter(
          (f) =>
            f.family.toLowerCase().includes(q) ||
            (f.category ?? "").toLowerCase().includes(q) ||
            (f.designers ?? []).some((d) => d.toLowerCase().includes(q)),
        );
        matches.sort((a, b) => {
          const aExact = a.family.toLowerCase() === q ? 0 : a.family.toLowerCase().startsWith(q) ? 1 : 2;
          const bExact = b.family.toLowerCase() === q ? 0 : b.family.toLowerCase().startsWith(q) ? 1 : 2;
          return aExact - bExact || (a.popularity ?? 9999) - (b.popularity ?? 9999);
        });
      } else {
        matches = [...catalog].sort((a, b) => (a.popularity ?? 9999) - (b.popularity ?? 9999));
      }

      const items = matches
        .slice(0, limit)
        .map((e) => this.normalizeFont(e))
        .filter((item) => {
          if (filters?.license_policy === "commercial_safe" && item.commercial_use !== true) return false;
          if (filters?.license_policy === "no_attribution" && item.attribution_required !== false) return false;
          return true;
        });

      return {
        provider_id: this.providerId,
        items,
        status: "ok",
        total_hint: matches.length,
      };
    } catch (err) {
      this.lastStatus = "unavailable";
      return {
        provider_id: this.providerId,
        items: [],
        status: "error",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async getAsset(providerAssetId: string): Promise<NormalizedVisualAsset | null> {
    const clean = slugify(providerAssetId.replace(/^google_fonts:/, ""));
    const catalog = await this.fetchCatalog();
    const found = catalog.find((f) => slugify(f.family) === clean);
    return found ? this.normalizeFont(found) : null;
  }

  async getLicense(providerAssetId: string): Promise<LicenseSnapshot | null> {
    const asset = await this.getAsset(providerAssetId);
    return asset ? buildLicenseSnapshot(asset) : null;
  }

  async getDownloadReference(providerAssetId: string): Promise<AssetDownloadReference | null> {
    const asset = await this.getAsset(providerAssetId);
    if (!asset || !asset.download_reference) return null;
    const slug = slugify(asset.title);
    const cssPath = assertSafeFoundryTargetPath(`src/styles/font-${slug}.css`);
    const cssContent = [
      `/* ${asset.title} (${asset.license_id}) via Google Fonts */`,
      `@import url('${asset.download_reference}');`,
      "",
      `:root {`,
      `  --font-foundry-${slug}: '${asset.title}', ui-sans-serif, system-ui, sans-serif;`,
      `}`,
      "",
      `.font-foundry-${slug} {`,
      `  font-family: var(--font-foundry-${slug});`,
      `}`,
      "",
    ].join("\n");

    return {
      asset_id: asset.asset_id,
      format: "css",
      mime_type: "text/css",
      files: [
        {
          suggested_path: cssPath,
          content: cssContent,
          mime_type: "text/css",
          is_binary: false,
        },
      ],
      dependencies: [],
      integrity_hash: sha256Hex(cssContent),
      usage_snippet: `import "./styles/font-${slug}.css";`,
    };
  }

  async getProviderStatus(): Promise<ProviderStatusInfo> {
    return {
      provider_id: this.providerId,
      name: this.name,
      kind: this.kind,
      enabled: this.enabled,
      status: this.lastStatus,
      supported_types: this.supportedTypes,
      base_url: this.baseUrl,
      policy_notes: this.policyNotes,
      last_checked_at: this.lastCheckedAt,
    };
  }
}

// ============================================================================
// E. Poly Haven Provider Adapter (Designed Interface, Disabled Until Enabled)
// ============================================================================

export class PolyHavenProviderAdapter implements VisualProviderAdapter {
  readonly providerId = "polyhaven";
  readonly name = "Poly Haven";
  readonly kind = "external_api" as const;
  readonly supportedTypes: VisualAssetType[] = ["model_3d", "texture", "hdri"];
  readonly enabled = false;
  readonly baseUrl = "https://api.polyhaven.com";
  readonly policyNotes =
    "Disabled in V1 until User-Agent identification, bandwidth budget, and CC0 3D/HDRI delivery policy are enabled.";

  async search(): Promise<ProviderSearchResult> {
    return {
      provider_id: this.providerId,
      items: [],
      status: "disabled",
      error: "Poly Haven provider is currently disabled pending bandwidth and caching configuration.",
    };
  }

  async getAsset(): Promise<NormalizedVisualAsset | null> {
    return null;
  }

  async getLicense(): Promise<LicenseSnapshot | null> {
    return null;
  }

  async getDownloadReference(): Promise<AssetDownloadReference | null> {
    return null;
  }

  async getProviderStatus(): Promise<ProviderStatusInfo> {
    return {
      provider_id: this.providerId,
      name: this.name,
      kind: this.kind,
      enabled: false,
      status: "disabled",
      supported_types: this.supportedTypes,
      base_url: this.baseUrl,
      policy_notes: this.policyNotes,
      last_checked_at: nowIso(),
    };
  }
}

// ============================================================================
// F. Curated First-Party + Bundled MIT Lottie + User Uploads Adapter
// ============================================================================

interface CuratedAssetEntry {
  asset: NormalizedVisualAsset;
  files: Array<{
    suggested_path: string;
    content: string;
    mime_type: string;
  }>;
  dependencies?: AssetDependencySpec[];
}

function findBundledLottieDir(): string | null {
  let moduleDir = process.cwd();
  try {
    moduleDir = path.dirname(fileURLToPath(import.meta.url));
  } catch {
    // ignore
  }
  const candidates = [
    path.resolve(process.cwd(), "../cosmic-agent/src/icons/packs/lottie-mit"),
    path.resolve(process.cwd(), "artifacts/cosmic-agent/src/icons/packs/lottie-mit"),
    path.resolve(moduleDir, "../../../../cosmic-agent/src/icons/packs/lottie-mit"),
    path.resolve(moduleDir, "../../../cosmic-agent/src/icons/packs/lottie-mit"),
    "/app/applet/artifacts/cosmic-agent/src/icons/packs/lottie-mit",
  ];
  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  return null;
}

const EDITORIAL_HERO_SPLIT_TSX = `import type { ReactNode } from "react";

export interface EditorialHeroSplitProps {
  eyebrow?: string;
  headline?: string;
  subheadline?: string;
  primaryActionLabel?: string;
  onPrimaryAction?: () => void;
  secondaryActionLabel?: string;
  onSecondaryAction?: () => void;
  mediaSlot?: ReactNode;
}

export function EditorialHeroSplit({
  eyebrow = "Built with precision",
  headline = "Design systems engineered for speed and clarity.",
  subheadline = "Compose interfaces with verified typography, crisp vector iconography, and accessible primitives ready for production.",
  primaryActionLabel = "Launch Workspace",
  onPrimaryAction,
  secondaryActionLabel = "Inspect Tokens",
  onSecondaryAction,
  mediaSlot,
}: EditorialHeroSplitProps) {
  return (
    <section className="relative overflow-hidden border-b border-zinc-800/80 bg-zinc-950 text-zinc-100">
      <div className="mx-auto grid max-w-6xl gap-10 px-6 py-20 lg:grid-cols-12 lg:items-center">
        <div className="lg:col-span-7 space-y-6">
          <p className="font-mono text-xs uppercase tracking-[0.18em] text-zinc-400">
            {eyebrow}
          </p>
          <h1 className="text-4xl font-bold tracking-tight text-zinc-50 sm:text-5xl">
            {headline}
          </h1>
          <p className="max-w-xl text-base leading-relaxed text-zinc-400">
            {subheadline}
          </p>
          <div className="flex flex-wrap items-center gap-3 pt-2">
            <button
              type="button"
              onClick={onPrimaryAction}
              className="rounded-lg bg-zinc-100 px-5 py-2.5 text-sm font-semibold text-zinc-950 transition hover:bg-white"
            >
              {primaryActionLabel}
            </button>
            <button
              type="button"
              onClick={onSecondaryAction}
              className="rounded-lg border border-zinc-700 px-5 py-2.5 text-sm font-medium text-zinc-200 transition hover:border-zinc-500 hover:bg-zinc-900"
            >
              {secondaryActionLabel}
            </button>
          </div>
        </div>
        <div className="lg:col-span-5">
          {mediaSlot ?? (
            <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-6 shadow-2xl">
              <div className="aspect-[4/3] rounded-lg border border-zinc-800 bg-gradient-to-br from-zinc-900 via-zinc-950 to-slate-900 p-5 flex flex-col justify-between">
                <div className="flex items-center justify-between font-mono text-xs text-zinc-400">
                  <span>VISUAL ARCHITECTURE</span>
                  <span>v1.0</span>
                </div>
                <div className="space-y-2">
                  <div className="h-2.5 w-3/4 rounded bg-zinc-700/70" />
                  <div className="h-2.5 w-1/2 rounded bg-zinc-800" />
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
`;

const BENTO_FEATURES_TSX = `export interface BentoFeatureItem {
  title: string;
  description: string;
  metric?: string;
}

const DEFAULT_FEATURES: BentoFeatureItem[] = [
  { title: "Normalized Catalog", description: "Unified search across vetted open libraries and component registries.", metric: "4 sources" },
  { title: "License Gate", description: "Verifies commercial-use and attribution rules prior to file writes.", metric: "SPDX" },
  { title: "Safe SVG Pipeline", description: "Strips scripts, external uses, and DTD entities automatically.", metric: "0 XSS" },
];

export function BentoFeatureGrid({ items = DEFAULT_FEATURES }: { items?: BentoFeatureItem[] }) {
  return (
    <section className="mx-auto max-w-6xl px-6 py-16">
      <div className="grid gap-4 md:grid-cols-3">
        {items.map((item) => (
          <article key={item.title} className="rounded-xl border border-zinc-800 bg-zinc-950/90 p-6">
            {item.metric && <div className="font-mono text-xs text-zinc-400 mb-3">{item.metric}</div>}
            <h3 className="text-base font-semibold text-zinc-100">{item.title}</h3>
            <p className="mt-2 text-sm leading-relaxed text-zinc-400">{item.description}</p>
          </article>
        ))}
      </div>
    </section>
  );
}
`;

const COSMIC_AURORA_CSS = `/* Cosmic Grid Aurora Background — First-party MIT asset */
.cosmic-grid-aurora-bg {
  background-color: #09090b;
  background-image:
    radial-gradient(circle at 75% 15%, rgba(161, 161, 166, 0.14), transparent 42%),
    radial-gradient(circle at 20% 85%, rgba(127, 193, 147, 0.08), transparent 38%),
    linear-gradient(to right, rgba(161, 161, 166, 0.06) 1px, transparent 1px),
    linear-gradient(to bottom, rgba(161, 161, 166, 0.06) 1px, transparent 1px);
  background-size: 100% 100%, 100% 100%, 36px 36px, 36px 36px;
}
`;

const ORBITAL_MESH_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360" fill="none">
  <rect width="640" height="360" rx="16" fill="#09090b"/>
  <circle cx="320" cy="180" r="128" stroke="#3f3f46" stroke-width="1.2" stroke-dasharray="4 6"/>
  <circle cx="320" cy="180" r="84" stroke="#71717a" stroke-width="1.2"/>
  <circle cx="320" cy="180" r="38" fill="#18181b" stroke="#a1a1aa" stroke-width="1.5"/>
  <circle cx="404" cy="180" r="7" fill="#7fc193"/>
  <circle cx="212" cy="112" r="5" fill="#d4d4d8"/>
</svg>`;

export class CuratedAndUploadsAdapter implements VisualProviderAdapter {
  readonly providerId = "cosmic_curated";
  readonly name = "Cosmic Curated & Uploads";
  readonly kind = "curated" as const;
  readonly supportedTypes: VisualAssetType[] = [
    "animation",
    "section",
    "background",
    "illustration",
    "ui_component",
    "icon",
    "image",
  ];
  readonly enabled = true;
  readonly baseUrl = null;
  readonly policyNotes =
    "First-party MIT sections, illustrations, backgrounds, bundled MIT Lottie animations, and project-scoped private uploads.";

  private curatedMap: Map<string, CuratedAssetEntry> | null = null;

  private buildCuratedCatalog(): Map<string, CuratedAssetEntry> {
    if (this.curatedMap) return this.curatedMap;
    const map = new Map<string, CuratedAssetEntry>();
    const ts = nowIso();

    const curatedDefs: Array<{
      id: string;
      title: string;
      description: string;
      asset_type: VisualAssetType;
      category: VisualCategoryId;
      tags: string[];
      format: string;
      preview_svg?: string;
      files: Array<{ suggested_path: string; content: string; mime_type: string }>;
      framework_compatibility: string[];
    }> = [
      {
        id: "editorial-hero-split-section",
        title: "Editorial Hero Split Section",
        description:
          "Two-column hero section with eyebrow, headline, dual CTA actions, and architectural media slot.",
        asset_type: "section",
        category: "sections",
        tags: ["hero", "editorial", "landing", "split", "react", "tailwind"],
        format: "tsx",
        files: [
          {
            suggested_path: "src/components/sections/EditorialHeroSplit.tsx",
            content: EDITORIAL_HERO_SPLIT_TSX,
            mime_type: "text/typescript",
          },
        ],
        framework_compatibility: ["react", "nextjs", "vite"],
      },
      {
        id: "bento-feature-grid-section",
        title: "Bento Feature Grid Section",
        description:
          "Minimal three-column feature grid with tabular metric labels and monochrome surfaces.",
        asset_type: "section",
        category: "sections",
        tags: ["bento", "features", "grid", "saas", "react", "tailwind"],
        format: "tsx",
        files: [
          {
            suggested_path: "src/components/sections/BentoFeatureGrid.tsx",
            content: BENTO_FEATURES_TSX,
            mime_type: "text/typescript",
          },
        ],
        framework_compatibility: ["react", "nextjs", "vite"],
      },
      {
        id: "cosmic-grid-aurora-bg",
        title: "Cosmic Grid Aurora Background",
        description:
          "Subtle architectural 36px coordinate grid with atmospheric obsidian-slate radial depth.",
        asset_type: "background",
        category: "backgrounds",
        tags: ["background", "grid", "aurora", "dark", "css"],
        format: "css",
        files: [
          {
            suggested_path: "src/styles/cosmic-grid-aurora.css",
            content: COSMIC_AURORA_CSS,
            mime_type: "text/css",
          },
        ],
        framework_compatibility: ["react", "nextjs", "vite", "html"],
      },
      {
        id: "orbital-mesh-illustration",
        title: "Orbital Telemetry Illustration",
        description: "Clean monochrome orbital geometry vector illustration for empty states & heroes.",
        asset_type: "illustration",
        category: "illustrations",
        tags: ["illustration", "orbital", "svg", "telemetry", "minimal"],
        format: "svg",
        preview_svg: ORBITAL_MESH_SVG,
        files: [
          {
            suggested_path: "src/assets/illustrations/orbital-mesh.svg",
            content: ORBITAL_MESH_SVG,
            mime_type: "image/svg+xml",
          },
        ],
        framework_compatibility: ["react", "nextjs", "vite", "html"],
      },
    ];

    for (const def of curatedDefs) {
      const digest = sha256Hex(def.files.map((f) => f.content).join("\n"));
      map.set(def.id, {
        asset: {
          asset_id: `cosmic_curated:${def.id}`,
          provider_id: "cosmic_curated",
          provider_asset_id: def.id,
          title: def.title,
          description: def.description,
          asset_type: def.asset_type,
          category: def.category,
          tags: def.tags,
          preview_url: null,
          preview_svg: def.preview_svg ?? null,
          source_url: `https://cosmicagent.dev/visual-foundry/curated/${def.id}`,
          download_reference: `cosmic_curated:${def.id}`,
          format: def.format,
          dimensions: def.preview_svg ? { width: 640, height: 360 } : null,
          framework_compatibility: def.framework_compatibility,
          dependencies: [],
          version: "1.0.0",
          creator: "Cosmic Visual Foundry",
          license_id: "MIT",
          license_url: "https://opensource.org/licenses/MIT",
          attribution_required: false,
          commercial_use: true,
          modification_allowed: true,
          redistribution_allowed: true,
          license_verified_at: ts,
          integrity_hash: digest,
          metadata_updated_at: ts,
        },
        files: def.files,
      });
    }

    // Load bundled MIT Lottie animations from src/icons/packs/lottie-mit
    const lottieDir = findBundledLottieDir();
    if (lottieDir) {
      const files = readdirSync(lottieDir)
        .filter((f) => f.endsWith(".json"))
        .sort();
      for (const file of files) {
        const slug = file.replace(/\.json$/, "");
        const fullPath = path.join(lottieDir, file);
        const rawJson = readFileSync(fullPath, "utf8");
        const check = validateLottieJson(rawJson);
        if (!check.ok) continue;

        const svgPairPath = path.join(lottieDir, `${slug}.svg`);
        let previewSvg: string | null = null;
        if (existsSync(svgPairPath)) {
          const cleanSvg = sanitizeSvgContent(readFileSync(svgPairPath, "utf8"));
          if (cleanSvg.ok) previewSvg = cleanSvg.sanitized;
        }

        const id = `lottie-${slug}`;
        const titleSlug = slug
          .split("-")
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
          .join(" ");
        map.set(id, {
          asset: {
            asset_id: `cosmic_curated:${id}`,
            provider_id: "cosmic_curated",
            provider_asset_id: id,
            title: `${titleSlug} Lottie`,
            description: `MIT-licensed lightweight Lottie JSON micro-animation for '${slug}' state.`,
            asset_type: "animation",
            category: "animations",
            tags: ["lottie", "animation", "mit", ...slug.split("-")],
            preview_url: null,
            preview_svg: previewSvg,
            source_url: `https://cosmicagent.dev/visual-foundry/lottie/${slug}`,
            download_reference: `cosmic_curated:${id}`,
            format: "lottie-json",
            dimensions: { width: 24, height: 24 },
            framework_compatibility: ["react", "nextjs", "vite", "html"],
            dependencies: ["lottie-web"],
            version: "1.0.0",
            creator: "Cosmic Ocean MIT Lottie Pack",
            license_id: "MIT",
            license_url: "https://opensource.org/licenses/MIT",
            attribution_required: false,
            commercial_use: true,
            modification_allowed: true,
            redistribution_allowed: true,
            license_verified_at: ts,
            integrity_hash: sha256Hex(rawJson),
            metadata_updated_at: ts,
          },
          files: [
            {
              suggested_path: `src/assets/animations/${slug}.json`,
              content: rawJson,
              mime_type: "application/json",
            },
          ],
          dependencies: [{ name: "lottie-web", version: "^5.12.2" }],
        });
      }
    }

    this.curatedMap = map;
    return map;
  }

  private async listUserUploads(ownerId?: string, projectId?: string): Promise<NormalizedVisualAsset[]> {
    if (!ownerId) return [];
    const rows = await db
      .select()
      .from(visualAssetMetadataTable)
      .where(
        and(
          eq(visualAssetMetadataTable.ownerId, ownerId),
          eq(visualAssetMetadataTable.isPrivateUpload, true),
        ),
      );

    return rows
      .filter((r) => !projectId || r.projectId === projectId)
      .map((r) => ({
        asset_id: r.assetId,
        provider_id: r.providerId,
        provider_asset_id: r.providerAssetId,
        title: r.title,
        description: r.description,
        asset_type: r.assetType as VisualAssetType,
        category: r.category as VisualCategoryId,
        tags: r.tags ?? [],
        preview_url: r.previewUrl ?? null,
        preview_svg: r.previewSvg ?? null,
        source_url: r.sourceUrl,
        download_reference: r.downloadReference ?? null,
        format: r.format,
        dimensions: r.dimensions ?? null,
        framework_compatibility: r.frameworkCompatibility ?? [],
        dependencies: r.dependencies ?? [],
        version: r.version ?? null,
        creator: r.creator,
        license_id: r.licenseId,
        license_url: r.licenseUrl ?? null,
        attribution_required: r.attributionRequired ?? null,
        commercial_use: r.commercialUse ?? null,
        modification_allowed: r.modificationAllowed ?? null,
        redistribution_allowed: r.redistributionAllowed ?? null,
        license_verified_at: r.licenseVerifiedAt ? r.licenseVerifiedAt.toISOString() : null,
        integrity_hash: r.integrityHash ?? null,
        metadata_updated_at: r.metadataUpdatedAt.toISOString(),
        is_private_upload: true,
        owner_id: r.ownerId,
        project_id: r.projectId,
      }));
  }

  async search(query: string, filters?: Partial<ProviderSearchQuery>): Promise<ProviderSearchResult> {
    const map = this.buildCuratedCatalog();
    const curated = [...map.values()].map((e) => e.asset);
    const uploads = await this.listUserUploads(filters?.ownerId, filters?.projectId);
    const all = [...uploads, ...curated];
    const q = query.trim().toLowerCase();

    const filtered = all.filter((item) => {
      if (filters?.category === "uploads" && !item.is_private_upload) return false;
      if (filters?.asset_types && filters.asset_types.length > 0) {
        if (!filters.asset_types.includes(item.asset_type)) return false;
      }
      if (filters?.license_policy === "commercial_safe" && item.commercial_use !== true) return false;
      if (filters?.license_policy === "no_attribution" && item.attribution_required !== false) return false;
      if (filters?.license_policy === "modifiable" && item.modification_allowed !== true) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.asset_type.toLowerCase().includes(q) ||
        item.tags.some((t) => t.toLowerCase().includes(q))
      );
    });

    const limit = Math.max(1, Math.min(48, filters?.limit ?? 24));
    return {
      provider_id: this.providerId,
      items: filtered.slice(0, limit),
      status: "ok",
      total_hint: filtered.length,
    };
  }

  async getAsset(
    providerAssetId: string,
    context?: { ownerId?: string; projectId?: string },
  ): Promise<NormalizedVisualAsset | null> {
    const clean = providerAssetId.replace(/^cosmic_curated:/, "").replace(/^user_upload:/, "");
    const curated = this.buildCuratedCatalog().get(clean);
    if (curated) return curated.asset;

    if (!context?.ownerId) return null;
    const rows = await db
      .select()
      .from(visualAssetMetadataTable)
      .where(
        and(
          eq(visualAssetMetadataTable.assetId, `user_upload:${clean}`),
          eq(visualAssetMetadataTable.ownerId, context.ownerId),
        ),
      );
    const r = rows[0];
    if (!r) return null;
    if (context.projectId && r.projectId && r.projectId !== context.projectId) {
      return null;
    }

    return {
      asset_id: r.assetId,
      provider_id: r.providerId,
      provider_asset_id: r.providerAssetId,
      title: r.title,
      description: r.description,
      asset_type: r.assetType as VisualAssetType,
      category: r.category as VisualCategoryId,
      tags: r.tags ?? [],
      preview_url: r.previewUrl ?? null,
      preview_svg: r.previewSvg ?? null,
      source_url: r.sourceUrl,
      download_reference: r.downloadReference ?? null,
      format: r.format,
      dimensions: r.dimensions ?? null,
      framework_compatibility: r.frameworkCompatibility ?? [],
      dependencies: r.dependencies ?? [],
      version: r.version ?? null,
      creator: r.creator,
      license_id: r.licenseId,
      license_url: r.licenseUrl ?? null,
      attribution_required: r.attributionRequired ?? null,
      commercial_use: r.commercialUse ?? null,
      modification_allowed: r.modificationAllowed ?? null,
      redistribution_allowed: r.redistributionAllowed ?? null,
      license_verified_at: r.licenseVerifiedAt ? r.licenseVerifiedAt.toISOString() : null,
      integrity_hash: r.integrityHash ?? null,
      metadata_updated_at: r.metadataUpdatedAt.toISOString(),
      is_private_upload: true,
      owner_id: r.ownerId,
      project_id: r.projectId,
    };
  }

  async getLicense(
    providerAssetId: string,
    context?: { ownerId?: string; projectId?: string },
  ): Promise<LicenseSnapshot | null> {
    const asset = await this.getAsset(providerAssetId, context);
    return asset ? buildLicenseSnapshot(asset) : null;
  }

  async getDownloadReference(
    providerAssetId: string,
    context?: { ownerId?: string; projectId?: string },
  ): Promise<AssetDownloadReference | null> {
    const clean = providerAssetId.replace(/^cosmic_curated:/, "").replace(/^user_upload:/, "");
    const curated = this.buildCuratedCatalog().get(clean);
    if (curated) {
      return {
        asset_id: curated.asset.asset_id,
        format: curated.asset.format,
        mime_type: curated.files[0]?.mime_type ?? "text/plain",
        files: curated.files.map((f) => ({
          suggested_path: assertSafeFoundryTargetPath(f.suggested_path),
          content: f.content,
          mime_type: f.mime_type,
          is_binary: false,
        })),
        dependencies: curated.dependencies ?? [],
        integrity_hash: curated.asset.integrity_hash ?? sha256Hex(curated.files[0]?.content ?? ""),
      };
    }

    if (!context?.ownerId) return null;
    const rows = await db
      .select()
      .from(visualAssetMetadataTable)
      .where(
        and(
          eq(visualAssetMetadataTable.assetId, `user_upload:${clean}`),
          eq(visualAssetMetadataTable.ownerId, context.ownerId),
        ),
      );
    const r = rows[0];
    if (!r || !r.payloadJson) return null;
    const payload = r.payloadJson as {
      filename?: string;
      textContent?: string;
      contentBase64?: string;
      mimeType?: string;
      isBinary?: boolean;
    };
    const safeFilename = path.basename(payload.filename || `${clean}.${r.format}`).replace(/[^a-zA-Z0-9._-]/g, "-");
    const targetPath = assertSafeFoundryTargetPath(`src/assets/uploads/${safeFilename}`);
    return {
      asset_id: r.assetId,
      format: r.format,
      mime_type: payload.mimeType || "application/octet-stream",
      files: [
        {
          suggested_path: targetPath,
          ...(payload.isBinary ? { content_base64: payload.contentBase64 } : { content: payload.textContent }),
          mime_type: payload.mimeType || "application/octet-stream",
          is_binary: Boolean(payload.isBinary),
        },
      ],
      dependencies: [],
      integrity_hash: r.integrityHash ?? "",
    };
  }

  async getProviderStatus(): Promise<ProviderStatusInfo> {
    return {
      provider_id: this.providerId,
      name: this.name,
      kind: this.kind,
      enabled: true,
      status: "healthy",
      supported_types: this.supportedTypes,
      base_url: null,
      policy_notes: this.policyNotes,
      last_checked_at: nowIso(),
    };
  }
}
