import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  and,
  db,
  desc,
  eq,
  visualAssetMetadataTable,
  visualAssetProvenanceTable,
  visualCollectionItemsTable,
  visualCollectionsTable,
  visualInstallPlansTable,
  visualLicenseRecordsTable,
  visualProjectAttachmentsTable,
  visualProjectDesignBriefsTable,
  visualUserFavoritesTable,
} from "@workspace/db";
import {
  canReadWorkspace,
  canWriteWorkspace,
  recordGovernanceAudit,
  resolveWorkspaceAccess,
  type WorkspaceAccess,
} from "../ruflo/phase13-governance";
import {
  assertWorkspacePath,
  ensureWorkspace,
  readWorkspaceFile,
  writeWorkspaceFile,
} from "../workspace/local-workspace";
import {
  CuratedAndUploadsAdapter,
  GoogleFontsProviderAdapter,
  IconifyProviderAdapter,
  OpenverseProviderAdapter,
  PolyHavenProviderAdapter,
  ShadcnRegistryAdapter,
} from "./providers";
import {
  assertSafeFoundryTargetPath,
  buildLicenseSnapshot,
  evaluateLicenseForInstall,
  inspectUploadedAssetBuffer,
  sanitizeSvgContent,
  sha256Hex,
  validateLottieJson,
} from "./security";
import type {
  AssetDownloadReference,
  AssetProvenanceRecord,
  DetectedWorkspaceStack,
  LicenseEvaluationResult,
  LicenseSnapshot,
  NormalizedVisualAsset,
  ProjectAttachment,
  ProjectDesignBrief,
  ProviderSearchQuery,
  ProviderSearchResult,
  ProviderStatusInfo,
  VisualAssetType,
  VisualCategoryId,
  VisualCollectionRecord,
  VisualInstallPlan,
  VisualInstallPlannedDependency,
  VisualInstallPlannedFile,
  VisualProviderAdapter,
} from "./types";
import {
  hydrateDesignDnaFromBrief,
  inspectWorkspaceDesignSystem,
  mergeDesignDna,
  type MergeDesignDnaResult,
  type ProjectDesignDna,
} from "./design-dna";

const CATEGORY_TO_TYPES: Record<VisualCategoryId, VisualAssetType[] | undefined> = {
  all: undefined,
  icons: ["icon"],
  illustrations: ["illustration", "image"],
  animations: ["animation"],
  components: ["ui_component"],
  sections: ["section"],
  typography: ["font"],
  backgrounds: ["background", "texture", "image"],
  "3d": ["model_3d", "texture", "hdri"],
  uploads: undefined,
};

const CURATED_COLLECTIONS_BLUEPRINT: Array<{
  id: string;
  name: string;
  description: string;
  tags: string[];
  assetIds: string[];
}> = [
  {
    id: "curated-cosmic-monochrome",
    name: "Cosmic Ocean Monochrome Essentials",
    description: "Editorial hero sections, architectural grid surfaces, and crisp MIT illustrations.",
    tags: ["monochrome", "editorial", "sections"],
    assetIds: [
      "cosmic_curated:editorial-hero-split-section",
      "cosmic_curated:bento-feature-grid-section",
      "cosmic_curated:cosmic-grid-aurora-bg",
      "cosmic_curated:orbital-mesh-illustration",
    ],
  },
  {
    id: "curated-mit-motion",
    name: "MIT Motion Micro-Interactions",
    description: "Lightweight verified MIT Lottie JSON animations safe for instant workspace install.",
    tags: ["lottie", "animation", "mit"],
    assetIds: [
      "cosmic_curated:lottie-loading",
      "cosmic_curated:lottie-checkmark",
      "cosmic_curated:lottie-explore",
      "cosmic_curated:lottie-activity",
    ],
  },
];

function extractMajorVersion(spec: string | null | undefined): number | null {
  if (!spec) return null;
  const m = spec.match(/(\d+)\.\d+/);
  if (m) return Number.parseInt(m[1], 10);
  const single = spec.match(/^\D*(\d+)$/);
  return single ? Number.parseInt(single[1], 10) : null;
}

function defaultTargetPathForAsset(
  asset: NormalizedVisualAsset,
  origSuggestedPath: string,
  stack: DetectedWorkspaceStack,
): string {
  const safeOrig = assertSafeFoundryTargetPath(origSuggestedPath);
  if (stack.src_prefix === "" && safeOrig.startsWith("src/")) {
    // Keep clean src/... paths by default unless Next.js app dir without src
    return safeOrig;
  }
  if (asset.asset_type === "icon" && !safeOrig.includes("assets/icons")) {
    return assertSafeFoundryTargetPath(`src/assets/icons/${path.posix.basename(safeOrig)}`);
  }
  return safeOrig;
}

export class VisualFoundryService {
  private readonly adapters: VisualProviderAdapter[];
  private readonly adapterMap: Map<string, VisualProviderAdapter>;
  private readonly assetCache = new Map<string, NormalizedVisualAsset>();

  constructor(customAdapters?: VisualProviderAdapter[]) {
    this.adapters = customAdapters ?? [
      new IconifyProviderAdapter(),
      new ShadcnRegistryAdapter(),
      new GoogleFontsProviderAdapter(),
      new OpenverseProviderAdapter(),
      new CuratedAndUploadsAdapter(),
      new PolyHavenProviderAdapter(),
    ];
    this.adapterMap = new Map(this.adapters.map((a) => [a.providerId, a]));
  }

  private getCuratedAdapter(): CuratedAndUploadsAdapter | undefined {
    const adapter = this.adapterMap.get("cosmic_curated");
    return adapter instanceof CuratedAndUploadsAdapter ? adapter : undefined;
  }

  private async requireWorkspaceRead(userId: string, projectId: string): Promise<WorkspaceAccess> {
    const access = await resolveWorkspaceAccess(userId, projectId);
    if (!access || !canReadWorkspace(access.role)) {
      throw new Error("Access denied: you do not have permission to access this project.");
    }
    return access;
  }

  private async requireWorkspaceWrite(userId: string, projectId: string): Promise<WorkspaceAccess> {
    const access = await resolveWorkspaceAccess(userId, projectId);
    if (!access || !canWriteWorkspace(access.role)) {
      throw new Error("Access denied: write permission is required for this project.");
    }
    return access;
  }

  private async persistAssetCatalogEntry(asset: NormalizedVisualAsset): Promise<void> {
    this.assetCache.set(asset.asset_id, asset);
    const licSnapshot = buildLicenseSnapshot(asset);
    const ts = new Date();
    await db
      .insert(visualAssetMetadataTable)
      .values({
        assetId: asset.asset_id,
        providerId: asset.provider_id,
        providerAssetId: asset.provider_asset_id,
        title: asset.title,
        description: asset.description,
        assetType: asset.asset_type,
        category: asset.category,
        tags: asset.tags,
        previewUrl: asset.preview_url,
        sourceUrl: asset.source_url,
        downloadReference: asset.download_reference,
        format: asset.format,
        dimensions: asset.dimensions,
        frameworkCompatibility: asset.framework_compatibility,
        dependencies: asset.dependencies,
        version: asset.version,
        creator: asset.creator,
        licenseId: asset.license_id,
        licenseUrl: asset.license_url,
        attributionRequired: asset.attribution_required,
        commercialUse: asset.commercial_use,
        modificationAllowed: asset.modification_allowed,
        redistributionAllowed: asset.redistribution_allowed,
        licenseVerifiedAt: asset.license_verified_at ? new Date(asset.license_verified_at) : null,
        integrityHash: asset.integrity_hash,
        metadataUpdatedAt: ts,
        previewSvg: asset.preview_svg ?? null,
        ownerId: asset.owner_id ?? null,
        projectId: asset.project_id ?? null,
        isPrivateUpload: Boolean(asset.is_private_upload),
      })
      .onConflictDoUpdate({
        target: visualAssetMetadataTable.assetId,
        set: {
          title: asset.title,
          description: asset.description,
          previewUrl: asset.preview_url,
          previewSvg: asset.preview_svg ?? null,
          licenseId: asset.license_id,
          licenseUrl: asset.license_url,
          commercialUse: asset.commercial_use,
          attributionRequired: asset.attribution_required,
          integrityHash: asset.integrity_hash,
          metadataUpdatedAt: ts,
        },
      });

    await db
      .insert(visualLicenseRecordsTable)
      .values({
        id: `lic_${sha256Hex(asset.asset_id).slice(0, 20)}`,
        assetId: asset.asset_id,
        licenseId: licSnapshot.license_id,
        licenseName: licSnapshot.license_id,
        licenseUrl: licSnapshot.license_url,
        attributionRequired: licSnapshot.attribution_required,
        commercialUse: licSnapshot.commercial_use,
        modificationAllowed: licSnapshot.modification_allowed,
        redistributionAllowed: licSnapshot.redistribution_allowed,
        attributionText: licSnapshot.attribution_text,
        verificationSource: asset.provider_id,
        verifiedAt: asset.license_verified_at ? new Date(asset.license_verified_at) : null,
        updatedAt: ts,
      })
      .onConflictDoUpdate({
        target: visualLicenseRecordsTable.assetId,
        set: {
          licenseId: licSnapshot.license_id,
          licenseUrl: licSnapshot.license_url,
          attributionRequired: licSnapshot.attribution_required,
          commercialUse: licSnapshot.commercial_use,
          verifiedAt: asset.license_verified_at ? new Date(asset.license_verified_at) : null,
          updatedAt: ts,
        },
      });
  }

  private resolveAdapterForAssetId(assetId: string): {
    adapter: VisualProviderAdapter | undefined;
    providerAssetId: string;
  } {
    const colonIdx = assetId.indexOf(":");
    if (colonIdx === -1) {
      return { adapter: undefined, providerAssetId: assetId };
    }
    const prefix = assetId.slice(0, colonIdx);
    const rest = assetId.slice(colonIdx + 1);
    if (prefix === "user_upload") {
      return { adapter: this.adapterMap.get("cosmic_curated"), providerAssetId: assetId };
    }
    return { adapter: this.adapterMap.get(prefix), providerAssetId: rest };
  }

  async listProviders(): Promise<ProviderStatusInfo[]> {
    return Promise.all(this.adapters.map((a) => a.getProviderStatus()));
  }

  async searchCatalog(opts: Partial<ProviderSearchQuery> = {}): Promise<{
    items: NormalizedVisualAsset[];
    provider_results: ProviderSearchResult[];
    total_hint: number;
    page: number;
    limit: number;
  }> {
    const query = (opts.query ?? "").trim();
    const category: VisualCategoryId = opts.category ?? "all";
    const limit = Math.max(1, Math.min(48, opts.limit ?? 20));
    const page = Math.max(1, opts.page ?? 1);
    const effectiveTypes =
      opts.asset_types && opts.asset_types.length > 0
        ? opts.asset_types
        : CATEGORY_TO_TYPES[category];

    const matchingAdapters = this.adapters.filter((adapter) => {
      if (!adapter.enabled) return false;
      if (category === "uploads" && adapter.providerId !== "cosmic_curated") return false;
      if (opts.provider_ids && opts.provider_ids.length > 0) {
        if (!opts.provider_ids.includes(adapter.providerId)) return false;
      }
      if (effectiveTypes && effectiveTypes.length > 0) {
        if (!adapter.supportedTypes.some((t) => effectiveTypes.includes(t))) return false;
      }
      return true;
    });

    const perAdapterLimit = Math.max(6, Math.ceil(limit / Math.max(1, matchingAdapters.length)) + 2);
    const providerResults = await Promise.all(
      matchingAdapters.map(async (adapter): Promise<ProviderSearchResult> => {
        try {
          return await adapter.search(query, {
            ...opts,
            asset_types: effectiveTypes,
            limit: perAdapterLimit,
            page,
          });
        } catch (err) {
          return {
            provider_id: adapter.providerId,
            items: [],
            status: "error",
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    );

    const seen = new Set<string>();
    let combined: NormalizedVisualAsset[] = [];
    for (const res of providerResults) {
      for (const item of res.items) {
        if (seen.has(item.asset_id)) continue;
        seen.add(item.asset_id);
        this.assetCache.set(item.asset_id, item);
        if (opts.framework) {
          const fw = opts.framework.toLowerCase();
          if (
            item.framework_compatibility.length > 0 &&
            !item.framework_compatibility.some((f) => f.toLowerCase() === fw)
          ) {
            continue;
          }
        }
        if (opts.style_tags && opts.style_tags.length > 0) {
          const hay = `${item.title} ${item.description} ${item.tags.join(" ")}`.toLowerCase();
          if (!opts.style_tags.some((tag) => hay.includes(tag.toLowerCase()))) continue;
        }
        if (opts.license_policy === "commercial_safe" && item.commercial_use !== true) continue;
        if (opts.license_policy === "no_attribution" && item.attribution_required !== false) continue;
        if (opts.license_policy === "modifiable" && item.modification_allowed !== true) continue;
        combined.push(item);
      }
    }

    if (opts.sort === "recent") {
      combined.sort((a, b) => b.metadata_updated_at.localeCompare(a.metadata_updated_at));
    }

    const totalHint = providerResults.reduce((acc, r) => acc + (r.total_hint ?? r.items.length), 0);
    combined = combined.slice(0, limit);

    return {
      items: combined,
      provider_results: providerResults,
      total_hint: Math.max(totalHint, combined.length),
      page,
      limit,
    };
  }

  async getAssetById(
    assetId: string,
    context?: { ownerId?: string; projectId?: string },
  ): Promise<{
    asset: NormalizedVisualAsset;
    license: LicenseSnapshot;
    license_evaluation: LicenseEvaluationResult;
    download_preview?: {
      format: string;
      suggested_paths: string[];
      dependencies: AssetDownloadReference["dependencies"];
      env_vars?: string[];
      usage_snippet?: string;
    };
  } | null> {
    const { adapter, providerAssetId } = this.resolveAdapterForAssetId(assetId);
    let asset: NormalizedVisualAsset | null = null;

    if (adapter) {
      asset = await adapter.getAsset(providerAssetId, context);
    }

    if (!asset) {
      // Never leak private uploads from another owner
      const cached = this.assetCache.get(assetId);
      if (cached && (!cached.is_private_upload || cached.owner_id === context?.ownerId)) {
        asset = cached;
      }
    }

    if (!asset) {
      const rows = await db
        .select()
        .from(visualAssetMetadataTable)
        .where(eq(visualAssetMetadataTable.assetId, assetId))
        .limit(1);
      const r = rows[0];
      if (r && (!r.isPrivateUpload || r.ownerId === context?.ownerId)) {
        asset = {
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
          is_private_upload: r.isPrivateUpload,
          owner_id: r.ownerId,
          project_id: r.projectId,
        };
      }
    }

    if (!asset) return null;
    if (asset.is_private_upload && asset.owner_id !== context?.ownerId) {
      return null;
    }

    const license = buildLicenseSnapshot(asset);
    const licenseEvaluation = evaluateLicenseForInstall(license);
    let downloadPreview:
      | {
          format: string;
          suggested_paths: string[];
          dependencies: AssetDownloadReference["dependencies"];
          env_vars?: string[];
          usage_snippet?: string;
        }
      | undefined;

    if (adapter) {
      try {
        const dl = await adapter.getDownloadReference(providerAssetId, context);
        if (dl) {
          downloadPreview = {
            format: dl.format,
            suggested_paths: dl.files.map((f) => f.suggested_path),
            dependencies: dl.dependencies,
            env_vars: dl.env_vars,
            usage_snippet: dl.usage_snippet,
          };
        }
      } catch {
        // Non-fatal metadata fallback
      }
    }

    return {
      asset,
      license,
      license_evaluation: licenseEvaluation,
      download_preview: downloadPreview,
    };
  }

  private async resolveAssetOrSnapshot(
    assetId: string,
    snapshot: NormalizedVisualAsset | undefined,
    context: { ownerId?: string; projectId?: string },
  ): Promise<NormalizedVisualAsset> {
    if (snapshot && snapshot.asset_id === assetId) {
      if (!snapshot.is_private_upload || snapshot.owner_id === context.ownerId) {
        return snapshot;
      }
    }
    const resolved = await this.getAssetById(assetId, context);
    if (!resolved) {
      throw new Error(`Visual asset '${assetId}' not found.`);
    }
    return resolved.asset;
  }

  // ==========================================================================
  // Account-Scoped Favorites & Collections
  // ==========================================================================

  async listFavorites(userId: string): Promise<NormalizedVisualAsset[]> {
    const rows = await db
      .select()
      .from(visualUserFavoritesTable)
      .where(eq(visualUserFavoritesTable.userId, userId))
      .orderBy(desc(visualUserFavoritesTable.createdAt));
    return rows.map((r) => r.assetSnapshot as unknown as NormalizedVisualAsset);
  }

  async addFavorite(
    userId: string,
    assetId: string,
    assetSnapshot?: NormalizedVisualAsset,
  ): Promise<{ favorite: NormalizedVisualAsset }> {
    const asset = await this.resolveAssetOrSnapshot(assetId, assetSnapshot, { ownerId: userId });
    await this.persistAssetCatalogEntry(asset);
    await db
      .insert(visualUserFavoritesTable)
      .values({
        id: `fav_${randomUUID().slice(0, 12)}`,
        userId,
        assetId,
        assetSnapshot: asset as unknown as Record<string, unknown>,
      })
      .onConflictDoUpdate({
        target: [visualUserFavoritesTable.userId, visualUserFavoritesTable.assetId],
        set: { assetSnapshot: asset as unknown as Record<string, unknown> },
      });
    return { favorite: asset };
  }

  async removeFavorite(userId: string, assetId: string): Promise<{ removed: boolean }> {
    const removed = await db
      .delete(visualUserFavoritesTable)
      .where(
        and(
          eq(visualUserFavoritesTable.userId, userId),
          eq(visualUserFavoritesTable.assetId, assetId),
        ),
      )
      .returning({ id: visualUserFavoritesTable.id });
    return { removed: removed.length > 0 };
  }

  async listCollections(userId: string): Promise<VisualCollectionRecord[]> {
    const userCols = await db
      .select()
      .from(visualCollectionsTable)
      .where(eq(visualCollectionsTable.ownerId, userId))
      .orderBy(desc(visualCollectionsTable.updatedAt));

    const userRecords: VisualCollectionRecord[] = await Promise.all(
      userCols.map(async (col) => {
        const items = await db
          .select()
          .from(visualCollectionItemsTable)
          .where(eq(visualCollectionItemsTable.collectionId, col.id));
        return {
          id: col.id,
          owner_id: col.ownerId ?? userId,
          kind: "user" as const,
          name: col.name,
          description: col.description,
          tags: col.tags ?? [],
          items: items.map((it) => it.assetSnapshot as unknown as NormalizedVisualAsset),
          created_at: col.createdAt.toISOString(),
          updated_at: col.updatedAt.toISOString(),
        };
      }),
    );

    const curatedAdapter = this.getCuratedAdapter();
    const now = new Date().toISOString();
    const curatedRecords: VisualCollectionRecord[] = await Promise.all(
      CURATED_COLLECTIONS_BLUEPRINT.map(async (bp) => {
        const resolved = await Promise.all(
          bp.assetIds.map((id) => curatedAdapter?.getAsset(id).catch(() => null) ?? null),
        );
        return {
          id: bp.id,
          owner_id: null,
          kind: "curated" as const,
          name: bp.name,
          description: bp.description,
          tags: bp.tags,
          items: resolved.filter((x): x is NormalizedVisualAsset => Boolean(x)),
          created_at: now,
          updated_at: now,
        };
      }),
    );

    return [...curatedRecords, ...userRecords];
  }

  async createCollection(
    userId: string,
    input: { name: string; description?: string; tags?: string[] },
  ): Promise<VisualCollectionRecord> {
    const cleanName = input.name.trim().slice(0, 120);
    if (!cleanName) throw new Error("A collection name is required.");
    const id = `col_${randomUUID().slice(0, 12)}`;
    const now = new Date();
    await db.insert(visualCollectionsTable).values({
      id,
      ownerId: userId,
      kind: "user",
      name: cleanName,
      description: (input.description ?? "").trim().slice(0, 500),
      tags: Array.isArray(input.tags) ? input.tags.slice(0, 12) : [],
      createdAt: now,
      updatedAt: now,
    });
    return {
      id,
      owner_id: userId,
      kind: "user",
      name: cleanName,
      description: (input.description ?? "").trim().slice(0, 500),
      tags: Array.isArray(input.tags) ? input.tags.slice(0, 12) : [],
      items: [],
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    };
  }

  async deleteCollection(userId: string, collectionId: string): Promise<{ removed: boolean }> {
    const [existing] = await db
      .select()
      .from(visualCollectionsTable)
      .where(
        and(eq(visualCollectionsTable.id, collectionId), eq(visualCollectionsTable.ownerId, userId)),
      )
      .limit(1);
    if (!existing) {
      throw new Error("Collection not found or access denied.");
    }
    await db
      .delete(visualCollectionsTable)
      .where(
        and(eq(visualCollectionsTable.id, collectionId), eq(visualCollectionsTable.ownerId, userId)),
      );
    return { removed: true };
  }

  async addItemToCollection(
    userId: string,
    collectionId: string,
    assetId: string,
    assetSnapshot?: NormalizedVisualAsset,
  ): Promise<{ collectionId: string; asset: NormalizedVisualAsset }> {
    const [col] = await db
      .select()
      .from(visualCollectionsTable)
      .where(
        and(eq(visualCollectionsTable.id, collectionId), eq(visualCollectionsTable.ownerId, userId)),
      )
      .limit(1);
    if (!col) {
      throw new Error("Collection not found or access denied.");
    }
    const asset = await this.resolveAssetOrSnapshot(assetId, assetSnapshot, { ownerId: userId });
    await this.persistAssetCatalogEntry(asset);
    await db
      .insert(visualCollectionItemsTable)
      .values({
        id: `colitem_${randomUUID().slice(0, 12)}`,
        collectionId,
        assetId,
        assetSnapshot: asset as unknown as Record<string, unknown>,
        addedByUserId: userId,
      })
      .onConflictDoUpdate({
        target: [visualCollectionItemsTable.collectionId, visualCollectionItemsTable.assetId],
        set: { assetSnapshot: asset as unknown as Record<string, unknown> },
      });
    return { collectionId, asset };
  }

  async removeItemFromCollection(
    userId: string,
    collectionId: string,
    assetId: string,
  ): Promise<{ removed: boolean }> {
    const [col] = await db
      .select()
      .from(visualCollectionsTable)
      .where(
        and(eq(visualCollectionsTable.id, collectionId), eq(visualCollectionsTable.ownerId, userId)),
      )
      .limit(1);
    if (!col) {
      throw new Error("Collection not found or access denied.");
    }
    const removed = await db
      .delete(visualCollectionItemsTable)
      .where(
        and(
          eq(visualCollectionItemsTable.collectionId, collectionId),
          eq(visualCollectionItemsTable.assetId, assetId),
        ),
      )
      .returning({ id: visualCollectionItemsTable.id });
    return { removed: removed.length > 0 };
  }

  // ==========================================================================
  // Project / Session Attachments (Zero workspace writes on Attach!)
  // ==========================================================================

  async listProjectAttachments(
    userId: string,
    projectId: string,
    sessionId?: string,
  ): Promise<ProjectAttachment[]> {
    const access = await this.requireWorkspaceRead(userId, projectId);
    const rows = await db
      .select()
      .from(visualProjectAttachmentsTable)
      .where(
        and(
          eq(visualProjectAttachmentsTable.userId, access.ownerId),
          eq(visualProjectAttachmentsTable.projectId, access.projectId),
        ),
      )
      .orderBy(desc(visualProjectAttachmentsTable.updatedAt));

    return rows
      .filter((r) => !sessionId || !r.sessionId || r.sessionId === sessionId)
      .map((r) => ({
        id: r.id,
        user_id: r.userId,
        project_id: r.projectId,
        session_id: r.sessionId ?? null,
        asset_id: r.assetId,
        scope: r.scope === "session" ? "session" : "project",
        intended_role: r.intendedRole,
        intended_usage: r.intendedUsage,
        asset: r.assetSnapshot as unknown as NormalizedVisualAsset,
        created_at: r.createdAt.toISOString(),
        updated_at: r.updatedAt.toISOString(),
      }));
  }

  async attachAssetToProject(input: {
    userId: string;
    projectId: string;
    sessionId?: string | null;
    assetId: string;
    intendedRole?: string;
    intendedUsage?: string;
    assetSnapshot?: NormalizedVisualAsset;
  }): Promise<ProjectAttachment> {
    const access = await this.requireWorkspaceWrite(input.userId, input.projectId);
    const asset = await this.resolveAssetOrSnapshot(input.assetId, input.assetSnapshot, {
      ownerId: access.ownerId,
      projectId: access.projectId,
    });
    await this.persistAssetCatalogEntry(asset);

    const existingRows = await db
      .select()
      .from(visualProjectAttachmentsTable)
      .where(
        and(
          eq(visualProjectAttachmentsTable.userId, access.ownerId),
          eq(visualProjectAttachmentsTable.projectId, access.projectId),
          eq(visualProjectAttachmentsTable.assetId, asset.asset_id),
        ),
      );
    const cleanSession = input.sessionId?.trim() || null;
    const match = existingRows.find((r) => (r.sessionId ?? null) === cleanSession);
    const scope: "project" | "session" = cleanSession ? "session" : "project";
    const intendedRole = (input.intendedRole?.trim() || asset.asset_type).slice(0, 120);
    const intendedUsage = (input.intendedUsage?.trim() || "").slice(0, 400);
    const now = new Date();

    if (match) {
      await db
        .update(visualProjectAttachmentsTable)
        .set({
          intendedRole,
          intendedUsage,
          assetSnapshot: asset as unknown as Record<string, unknown>,
          updatedAt: now,
        })
        .where(eq(visualProjectAttachmentsTable.id, match.id));
      return {
        id: match.id,
        user_id: access.ownerId,
        project_id: access.projectId,
        session_id: cleanSession,
        asset_id: asset.asset_id,
        scope,
        intended_role: intendedRole,
        intended_usage: intendedUsage,
        asset,
        created_at: match.createdAt.toISOString(),
        updated_at: now.toISOString(),
      };
    }

    const id = `att_${randomUUID().slice(0, 14)}`;
    await db.insert(visualProjectAttachmentsTable).values({
      id,
      userId: access.ownerId,
      projectId: access.projectId,
      sessionId: cleanSession,
      assetId: asset.asset_id,
      scope,
      intendedRole,
      intendedUsage,
      assetSnapshot: asset as unknown as Record<string, unknown>,
      createdAt: now,
      updatedAt: now,
    });

    return {
      id,
      user_id: access.ownerId,
      project_id: access.projectId,
      session_id: cleanSession,
      asset_id: asset.asset_id,
      scope,
      intended_role: intendedRole,
      intended_usage: intendedUsage,
      asset,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    };
  }

  async removeProjectAttachment(
    userId: string,
    projectId: string,
    attachmentId: string,
  ): Promise<{ removed: boolean }> {
    const access = await this.requireWorkspaceWrite(userId, projectId);
    const removed = await db
      .delete(visualProjectAttachmentsTable)
      .where(
        and(
          eq(visualProjectAttachmentsTable.id, attachmentId),
          eq(visualProjectAttachmentsTable.userId, access.ownerId),
          eq(visualProjectAttachmentsTable.projectId, access.projectId),
        ),
      )
      .returning({ id: visualProjectAttachmentsTable.id });
    return { removed: removed.length > 0 };
  }

  // ==========================================================================
  // Project Design Brief (Design DNA)
  // ==========================================================================

  async getDesignBrief(userId: string, projectId: string): Promise<ProjectDesignBrief | null> {
    const access = await this.requireWorkspaceRead(userId, projectId);
    const [row] = await db
      .select()
      .from(visualProjectDesignBriefsTable)
      .where(
        and(
          eq(visualProjectDesignBriefsTable.userId, access.ownerId),
          eq(visualProjectDesignBriefsTable.projectId, access.projectId),
        ),
      )
      .limit(1);
    if (!row) return null;
    return {
      user_id: row.userId,
      project_id: row.projectId,
      visual_style: row.visualStyle,
      brand_personality: row.brandPersonality,
      color_palette: row.colorPalette ?? [],
      typography_direction: row.typographyDirection,
      icon_style: row.iconStyle,
      motion_preference: row.motionPreference,
      layout_density: row.layoutDensity,
      notes: row.notes,
      design_dna: (row.designDna as Record<string, unknown> | null) ?? null,
      updated_at: row.updatedAt.toISOString(),
    };
  }

  async upsertDesignBrief(
    userId: string,
    projectId: string,
    body: Record<string, unknown>,
  ): Promise<ProjectDesignBrief> {
    const access = await this.requireWorkspaceWrite(userId, projectId);
    const existingBrief = await this.getDesignBrief(userId, projectId).catch(() => null);
    const existingDna = hydrateDesignDnaFromBrief(existingBrief, [], access.ownerId, access.projectId);
    const now = new Date();
    const palette = Array.isArray(body.color_palette)
      ? body.color_palette.map((c) => String(c).trim()).filter(Boolean).slice(0, 12)
      : [];

    const incomingDnaPatch: Record<string, unknown> = {
      visual_identity: {
        ...(typeof body.visual_style === "string" ? { design_style: body.visual_style } : {}),
        ...(typeof body.brand_personality === "string"
          ? { brand_personality: body.brand_personality }
          : {}),
      },
      color_system:
        palette.length > 0
          ? {
              ...(palette[0] ? { primary: palette[0] } : {}),
              ...(palette[1] ? { secondary: palette[1] } : {}),
              ...(palette[2] ? { accent: palette[2] } : {}),
              ...(palette[3] ? { background: palette[3] } : {}),
            }
          : undefined,
      typography:
        typeof body.typography_direction === "string" && body.typography_direction.trim()
          ? {
              heading_font: body.typography_direction,
              body_font: body.typography_direction,
            }
          : undefined,
      visual_assets: {
        ...(typeof body.icon_style === "string" ? { icon_family: body.icon_style } : {}),
        ...(typeof body.motion_preference === "string"
          ? { animation_style: body.motion_preference }
          : {}),
      },
      geometry:
        typeof body.layout_density === "string"
          ? { component_proportions: body.layout_density }
          : undefined,
      ...(typeof body.notes === "string" ? { notes: body.notes } : {}),
    };
    const mergedDna = mergeDesignDna({
      userId: access.ownerId,
      projectId: access.projectId,
      existingDna,
      incoming: incomingDnaPatch,
      actor: "user",
    }).dna;

    const normalized: ProjectDesignBrief = {
      user_id: access.ownerId,
      project_id: access.projectId,
      visual_style: String(body.visual_style ?? "").trim().slice(0, 200),
      brand_personality: String(body.brand_personality ?? "").trim().slice(0, 200),
      color_palette: palette,
      typography_direction: String(body.typography_direction ?? "").trim().slice(0, 200),
      icon_style: String(body.icon_style ?? "").trim().slice(0, 200),
      motion_preference: String(body.motion_preference ?? "subtle").trim().slice(0, 120),
      layout_density: String(body.layout_density ?? "balanced").trim().slice(0, 120),
      notes: String(body.notes ?? "").trim().slice(0, 1000),
      design_dna: mergedDna as unknown as Record<string, unknown>,
      updated_at: now.toISOString(),
    };

    await db
      .insert(visualProjectDesignBriefsTable)
      .values({
        id: `brief_${access.ownerId}_${access.projectId}`.slice(0, 120),
        userId: access.ownerId,
        projectId: access.projectId,
        visualStyle: normalized.visual_style,
        brandPersonality: normalized.brand_personality,
        colorPalette: normalized.color_palette,
        typographyDirection: normalized.typography_direction,
        iconStyle: normalized.icon_style,
        motionPreference: normalized.motion_preference,
        layoutDensity: normalized.layout_density,
        notes: normalized.notes,
        designDna: mergedDna as unknown as Record<string, unknown>,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [visualProjectDesignBriefsTable.userId, visualProjectDesignBriefsTable.projectId],
        set: {
          visualStyle: normalized.visual_style,
          brandPersonality: normalized.brand_personality,
          colorPalette: normalized.color_palette,
          typographyDirection: normalized.typography_direction,
          iconStyle: normalized.icon_style,
          motionPreference: normalized.motion_preference,
          layoutDensity: normalized.layout_density,
          notes: normalized.notes,
          designDna: mergedDna as unknown as Record<string, unknown>,
          updatedAt: now,
        },
      });

    return normalized;
  }

  async getDesignDna(
    userId: string,
    projectId: string,
    options?: { inspectWorkspace?: boolean },
  ): Promise<ProjectDesignDna> {
    const access = await this.requireWorkspaceRead(userId, projectId);
    const [brief, attachments, existingWorkspaceSystem] = await Promise.all([
      this.getDesignBrief(access.ownerId, access.projectId).catch(() => null),
      this.listProjectAttachments(access.ownerId, access.projectId).catch(() => []),
      options?.inspectWorkspace === false
        ? Promise.resolve(null)
        : inspectWorkspaceDesignSystem({ ownerId: access.ownerId, projectId: access.projectId }),
    ]);

    return hydrateDesignDnaFromBrief(
      brief,
      attachments,
      access.ownerId,
      access.projectId,
      existingWorkspaceSystem,
    );
  }

  async upsertDesignDna(input: {
    userId: string;
    projectId: string;
    incoming: Record<string, unknown>;
    actor: "user" | "eren";
    allowUserOverwrite?: boolean;
    lockFields?: string[];
    unlockFields?: string[];
  }): Promise<MergeDesignDnaResult> {
    const access = await this.requireWorkspaceWrite(input.userId, input.projectId);
    const [brief, attachments, existingWorkspaceSystem] = await Promise.all([
      this.getDesignBrief(access.ownerId, access.projectId).catch(() => null),
      this.listProjectAttachments(access.ownerId, access.projectId).catch(() => []),
      inspectWorkspaceDesignSystem({ ownerId: access.ownerId, projectId: access.projectId }),
    ]);

    const currentDna = brief
      ? hydrateDesignDnaFromBrief(
          brief,
          attachments,
          access.ownerId,
          access.projectId,
          existingWorkspaceSystem,
        )
      : existingWorkspaceSystem.preserved_existing_system
        ? hydrateDesignDnaFromBrief(
            null,
            attachments,
            access.ownerId,
            access.projectId,
            existingWorkspaceSystem,
          )
        : null;

    const merged = mergeDesignDna({
      userId: access.ownerId,
      projectId: access.projectId,
      existingDna: currentDna,
      incoming: input.incoming,
      actor: input.actor,
      allowUserOverwrite: input.allowUserOverwrite,
      lockFields: input.lockFields,
      unlockFields: input.unlockFields,
      existingWorkspaceSystem,
    });

    const dna = merged.dna;
    const now = new Date();
    const palette = [
      dna.color_system.primary,
      dna.color_system.secondary,
      dna.color_system.accent,
      dna.color_system.background,
    ].filter(Boolean);

    await db
      .insert(visualProjectDesignBriefsTable)
      .values({
        id: `brief_${access.ownerId}_${access.projectId}`.slice(0, 120),
        userId: access.ownerId,
        projectId: access.projectId,
        visualStyle: dna.visual_identity.design_style || brief?.visual_style || "",
        brandPersonality: dna.visual_identity.brand_personality || brief?.brand_personality || "",
        colorPalette: palette,
        typographyDirection: dna.typography.heading_font || brief?.typography_direction || "",
        iconStyle: dna.visual_assets.icon_family || brief?.icon_style || "",
        motionPreference: dna.visual_assets.animation_style || brief?.motion_preference || "subtle",
        layoutDensity: dna.geometry.component_proportions || brief?.layout_density || "balanced",
        notes: dna.notes || brief?.notes || "",
        designDna: dna as unknown as Record<string, unknown>,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [visualProjectDesignBriefsTable.userId, visualProjectDesignBriefsTable.projectId],
        set: {
          visualStyle: dna.visual_identity.design_style || brief?.visual_style || "",
          brandPersonality: dna.visual_identity.brand_personality || brief?.brand_personality || "",
          colorPalette: palette,
          typographyDirection: dna.typography.heading_font || brief?.typography_direction || "",
          iconStyle: dna.visual_assets.icon_family || brief?.icon_style || "",
          motionPreference: dna.visual_assets.animation_style || brief?.motion_preference || "subtle",
          layoutDensity: dna.geometry.component_proportions || brief?.layout_density || "balanced",
          notes: dna.notes || brief?.notes || "",
          designDna: dna as unknown as Record<string, unknown>,
          updatedAt: now,
        },
      });

    return merged;
  }

  // ==========================================================================
  // Private Project-Scoped Asset Uploads
  // ==========================================================================

  async uploadUserAsset(input: {
    userId: string;
    projectId: string;
    filename: string;
    title?: string;
    description?: string;
    assetType?: VisualAssetType;
    contentBase64: string;
    licenseId?: string;
    tags?: string[];
  }): Promise<NormalizedVisualAsset> {
    const access = await this.requireWorkspaceWrite(input.userId, input.projectId);
    const buf = Buffer.from(input.contentBase64, "base64");
    const inspected = inspectUploadedAssetBuffer(input.filename, buf);
    if (!inspected.ok) {
      throw new Error(inspected.error || "Unsupported or unrecognized upload file.");
    }

    const slug = path
      .basename(input.filename, path.extname(input.filename))
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "upload";
    const uploadKey = `${slug}-${randomUUID().slice(0, 8)}`;
    const assetId = `user_upload:${uploadKey}`;
    const ts = new Date();
    const tsIso = ts.toISOString();
    const digest = sha256Hex(inspected.sanitizedText ?? buf);
    const inferredType: VisualAssetType =
      input.assetType ??
      (inspected.format === "svg"
        ? "icon"
        : inspected.format === "lottie-json"
          ? "animation"
          : "image");
    const category: VisualCategoryId = "uploads";
    const licenseId = input.licenseId?.trim() || "Proprietary-Owner-Uploaded";

    const asset: NormalizedVisualAsset = {
      asset_id: assetId,
      provider_id: "user_upload",
      provider_asset_id: uploadKey,
      title: input.title?.trim() || path.basename(input.filename),
      description:
        input.description?.trim() ||
        `Private project upload (${inspected.format.toUpperCase()}) scoped to project ${access.projectId}.`,
      asset_type: inferredType,
      category,
      tags: Array.isArray(input.tags) ? ["upload", ...input.tags].slice(0, 12) : ["upload"],
      preview_url: null,
      preview_svg: inspected.format === "svg" ? inspected.sanitizedText ?? null : null,
      source_url: `cosmic://uploads/${access.projectId}/${uploadKey}`,
      download_reference: assetId,
      format: inspected.format,
      dimensions: null,
      framework_compatibility: ["react", "nextjs", "vite", "html"],
      dependencies: inspected.format === "lottie-json" ? ["lottie-web"] : [],
      version: "1.0.0",
      creator: `User ${access.ownerId}`,
      license_id: licenseId,
      license_url: null,
      attribution_required: false,
      commercial_use: true,
      modification_allowed: true,
      redistribution_allowed: false,
      license_verified_at: tsIso,
      integrity_hash: digest,
      metadata_updated_at: tsIso,
      is_private_upload: true,
      owner_id: access.ownerId,
      project_id: access.projectId,
    };

    await db.insert(visualAssetMetadataTable).values({
      assetId: asset.asset_id,
      providerId: asset.provider_id,
      providerAssetId: asset.provider_asset_id,
      title: asset.title,
      description: asset.description,
      assetType: asset.asset_type,
      category: asset.category,
      tags: asset.tags,
      previewUrl: null,
      sourceUrl: asset.source_url,
      downloadReference: asset.download_reference,
      format: asset.format,
      dimensions: null,
      frameworkCompatibility: asset.framework_compatibility,
      dependencies: asset.dependencies,
      version: asset.version,
      creator: asset.creator,
      licenseId: asset.license_id,
      licenseUrl: null,
      attributionRequired: false,
      commercialUse: true,
      modificationAllowed: true,
      redistributionAllowed: false,
      licenseVerifiedAt: ts,
      integrityHash: digest,
      metadataUpdatedAt: ts,
      previewSvg: asset.preview_svg ?? null,
      ownerId: access.ownerId,
      projectId: access.projectId,
      isPrivateUpload: true,
      payloadJson: {
        filename: path.basename(input.filename),
        mimeType: inspected.mimeType,
        isBinary: inspected.isBinary,
        ...(inspected.isBinary
          ? { contentBase64: buf.toString("base64") }
          : { textContent: inspected.sanitizedText }),
      },
    });

    return asset;
  }

  // ==========================================================================
  // Stack Detection, Dry-Run Planning & Verified Workspace Installation
  // ==========================================================================

  private async detectWorkspaceStack(
    workspaceOwnerId: string,
    projectId: string,
  ): Promise<DetectedWorkspaceStack> {
    const rootDir = await ensureWorkspace(workspaceOwnerId, projectId);
    let installedDeps: Record<string, string> = {};
    let framework: DetectedWorkspaceStack["framework"] = "unknown";
    let hasTailwind = false;
    let hasTypeScript = false;

    try {
      const pkg = await readWorkspaceFile(workspaceOwnerId, projectId, "package.json");
      const parsed = JSON.parse(pkg.content) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      installedDeps = {
        ...(parsed.dependencies ?? {}),
        ...(parsed.devDependencies ?? {}),
      };
      if (installedDeps.next) framework = "nextjs";
      else if (installedDeps.vite) framework = installedDeps.react ? "react" : "vite";
      else if (installedDeps.react) framework = "react";
      else if (Object.keys(installedDeps).length > 0) framework = "node";
      hasTailwind = Boolean(installedDeps.tailwindcss || installedDeps["@tailwindcss/vite"]);
      hasTypeScript = Boolean(installedDeps.typescript);
    } catch {
      // No package.json yet
    }

    if (!hasTypeScript) {
      try {
        await fs.access(path.join(rootDir, "tsconfig.json"));
        hasTypeScript = true;
      } catch {
        // ignore
      }
    }

    let packageManager: DetectedWorkspaceStack["package_manager"] = "unknown";
    for (const [lockfile, pm] of [
      ["pnpm-lock.yaml", "pnpm"],
      ["package-lock.json", "npm"],
      ["yarn.lock", "yarn"],
      ["bun.lockb", "bun"],
    ] as const) {
      try {
        await fs.access(path.join(rootDir, lockfile));
        packageManager = pm;
        break;
      } catch {
        // continue
      }
    }

    return {
      framework,
      has_typescript: hasTypeScript,
      has_tailwind: hasTailwind,
      src_prefix: "src/",
      package_manager: packageManager,
      installed_dependencies: installedDeps,
    };
  }

  async planVisualInstall(input: {
    userId: string;
    projectId: string;
    sessionId?: string | null;
    assetIds: string[];
    targetStack?: string;
    intendedUsage?: string;
    targetPathOverrides?: Record<string, string>;
  }): Promise<VisualInstallPlan> {
    const access = await this.requireWorkspaceRead(input.userId, input.projectId);
    if (!Array.isArray(input.assetIds) || input.assetIds.length === 0) {
      throw new Error("At least one asset_id is required to create an installation plan.");
    }

    const detectedStack = await this.detectWorkspaceStack(access.ownerId, access.projectId);
    const rootDir = await ensureWorkspace(access.ownerId, access.projectId);

    const targetFiles: VisualInstallPlannedFile[] = [];
    const conflicts: VisualInstallPlan["conflicts"] = [];
    const depMap = new Map<string, VisualInstallPlannedDependency>();
    const envVarSet = new Set<string>();
    const licenseChecks: VisualInstallPlan["license_checks"] = [];
    const blockReasons: string[] = [];
    const resolvedPayloadMap = new Map<
      string,
      {
        asset: NormalizedVisualAsset;
        dl: AssetDownloadReference;
        filePaths: string[];
      }
    >();

    for (const rawAssetId of input.assetIds.slice(0, 12)) {
      const { adapter, providerAssetId } = this.resolveAdapterForAssetId(rawAssetId);
      if (!adapter) {
        blockReasons.push(`No approved provider adapter found for '${rawAssetId}'.`);
        continue;
      }
      const asset = await adapter.getAsset(providerAssetId, {
        ownerId: access.ownerId,
        projectId: access.projectId,
      });
      if (!asset) {
        blockReasons.push(`Asset '${rawAssetId}' was not found or is inaccessible.`);
        continue;
      }

      const licSnap = buildLicenseSnapshot(asset);
      const licEval = evaluateLicenseForInstall(licSnap);
      licenseChecks.push({
        ...licEval,
        asset_id: asset.asset_id,
        license_id: licSnap.license_id,
      });
      if (!licEval.permitted) {
        blockReasons.push(licEval.reason || `License check blocked '${asset.asset_id}'.`);
        continue;
      }

      const dl = await adapter.getDownloadReference(providerAssetId, {
        ownerId: access.ownerId,
        projectId: access.projectId,
      });
      if (!dl || dl.files.length === 0) {
        blockReasons.push(`No installable payload available for '${asset.asset_id}'.`);
        continue;
      }

      const filePathsForAsset: string[] = [];
      for (const file of dl.files) {
        const overrideRaw = input.targetPathOverrides?.[asset.asset_id];
        const chosenRaw = overrideRaw || defaultTargetPathForAsset(asset, file.suggested_path, detectedStack);
        const safeTarget = assertSafeFoundryTargetPath(chosenRaw);

        // Enforce SVG/Lottie re-sanitization at plan time as well
        let finalBytes = 0;
        let digest = "";
        if (file.suggested_path.endsWith(".svg") && typeof file.content === "string") {
          const clean = sanitizeSvgContent(file.content);
          if (!clean.ok) {
            blockReasons.push(`SVG validation failed for '${asset.asset_id}': ${clean.error}`);
            continue;
          }
          finalBytes = Buffer.byteLength(clean.sanitized, "utf8");
          digest = sha256Hex(clean.sanitized);
        } else if (
          (file.suggested_path.endsWith(".json") && asset.format === "lottie-json") &&
          typeof file.content === "string"
        ) {
          const check = validateLottieJson(file.content);
          if (!check.ok) {
            blockReasons.push(`Lottie validation failed for '${asset.asset_id}': ${check.error}`);
            continue;
          }
          finalBytes = Buffer.byteLength(file.content, "utf8");
          digest = sha256Hex(file.content);
        } else if (file.is_binary && file.content_base64) {
          const rawBuf = Buffer.from(file.content_base64, "base64");
          finalBytes = rawBuf.byteLength;
          digest = sha256Hex(rawBuf);
        } else {
          const text = file.content ?? "";
          finalBytes = Buffer.byteLength(text, "utf8");
          digest = sha256Hex(text);
        }

        let exists = false;
        try {
          const absTarget = await assertWorkspacePath(rootDir, safeTarget, false);
          const stat = await fs.lstat(absTarget);
          exists = stat.isFile();
        } catch (err) {
          if (err instanceof Error && /escaped its boundary/i.test(err.message)) {
            throw err;
          }
        }

        if (exists) {
          conflicts.push({
            target_path: safeTarget,
            asset_id: asset.asset_id,
            reason: `Target file '${safeTarget}' already exists in workspace.`,
          });
        }

        filePathsForAsset.push(safeTarget);
        targetFiles.push({
          asset_id: asset.asset_id,
          target_path: safeTarget,
          exists,
          conflict: exists,
          mime_type: file.mime_type,
          is_binary: file.is_binary,
          byte_size: finalBytes,
          sha256: digest,
        });
      }

      for (const dep of dl.dependencies) {
        const installedVer = detectedStack.installed_dependencies[dep.name] ?? null;
        const reqMajor = extractMajorVersion(dep.version);
        const curMajor = extractMajorVersion(installedVer);
        const hasConflict = reqMajor !== null && curMajor !== null && reqMajor !== curMajor;
        depMap.set(dep.name, {
          name: dep.name,
          version: dep.version,
          installed_version: installedVer,
          conflict: hasConflict,
          conflict_reason: hasConflict
            ? `Workspace has ${dep.name}@${installedVer}, asset expects major v${reqMajor}.`
            : null,
        });
      }

      for (const envName of dl.env_vars ?? []) {
        envVarSet.add(envName);
      }

      resolvedPayloadMap.set(asset.asset_id, {
        asset,
        dl,
        filePaths: filePathsForAsset,
      });
    }

    const planId = `vfplan_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const canApply = blockReasons.length === 0 && targetFiles.length > 0;
    const now = new Date();

    const plan: VisualInstallPlan = {
      plan_id: planId,
      user_id: access.ownerId,
      project_id: access.projectId,
      session_id: input.sessionId?.trim() || null,
      asset_ids: [...resolvedPayloadMap.keys()],
      intended_usage: input.intendedUsage?.trim() || null,
      detected_stack: detectedStack,
      target_files: targetFiles,
      dependencies: [...depMap.values()],
      conflicts,
      env_vars: [...envVarSet],
      license_checks: licenseChecks,
      can_apply: canApply,
      block_reasons: blockReasons,
      status: canApply ? "planned" : "blocked",
      created_at: now.toISOString(),
    };

    const storedSnapshot = {
      plan,
      resolvedAssets: [...resolvedPayloadMap.entries()].map(([id, val]) => ({
        asset_id: id,
        asset: val.asset,
        files: val.dl.files.map((f, idx) => ({
          ...f,
          target_path: val.filePaths[idx] ?? assertSafeFoundryTargetPath(f.suggested_path),
        })),
      })),
    };

    await db.insert(visualInstallPlansTable).values({
      planId,
      userId: access.ownerId,
      projectId: access.projectId,
      sessionId: plan.session_id,
      assetIds: plan.asset_ids,
      planSnapshot: storedSnapshot as unknown as Record<string, unknown>,
      canApply: plan.can_apply,
      status: plan.status,
      createdAt: now,
    });

    return plan;
  }

  private async upsertThirdPartyNotices(
    workspaceOwnerId: string,
    projectId: string,
    entries: Array<{
      asset: NormalizedVisualAsset;
      installedPaths: string[];
    }>,
  ): Promise<void> {
    let existing = "";
    try {
      const read = await readWorkspaceFile(workspaceOwnerId, projectId, "THIRD_PARTY_NOTICES.md");
      existing = read.content;
    } catch {
      existing =
        "# Third-Party Visual & Component Notices\n\nThis file records provenance and attribution for visual assets installed via Cosmic Visual Foundry.\n\n";
    }

    let nextContent = existing.trimEnd() + "\n";
    for (const { asset, installedPaths } of entries) {
      const marker = `<!-- visual-foundry:${asset.asset_id} -->`;
      const block = [
        marker,
        `## ${asset.title} (\`${asset.asset_id}\`)`,
        `- **Provider**: ${asset.provider_id}`,
        `- **Creator / Author**: ${asset.creator}`,
        `- **License**: ${asset.license_id}${asset.license_url ? ` (${asset.license_url})` : ""}`,
        `- **Attribution Required**: ${asset.attribution_required ? "Yes" : "No"}`,
        `- **Source URL**: ${asset.source_url}`,
        `- **Installed Files**: ${installedPaths.map((p) => `\`${p}\``).join(", ")}`,
        ...(asset.integrity_hash ? [`- **Integrity SHA-256**: \`${asset.integrity_hash}\``] : []),
        "",
      ].join("\n");

      const existingMarkerIdx = nextContent.indexOf(marker);
      if (existingMarkerIdx !== -1) {
        const nextMarkerIdx = nextContent.indexOf("<!-- visual-foundry:", existingMarkerIdx + marker.length);
        const tail = nextMarkerIdx !== -1 ? nextContent.slice(nextMarkerIdx) : "";
        nextContent = `${nextContent.slice(0, existingMarkerIdx)}${block}\n${tail}`;
      } else {
        nextContent = `${nextContent}\n${block}`;
      }
    }

    await writeWorkspaceFile(workspaceOwnerId, projectId, "THIRD_PARTY_NOTICES.md", nextContent);
  }

  async applyVisualInstall(input: {
    userId: string;
    projectId: string;
    planId: string;
    overwriteConflicts?: boolean;
    sessionId?: string | null;
  }): Promise<{
    ok: boolean;
    plan_id: string;
    written_files: string[];
    notices_updated: boolean;
    dependencies_to_install: VisualInstallPlannedDependency[];
    provenance_records: AssetProvenanceRecord[];
  }> {
    const access = await this.requireWorkspaceWrite(input.userId, input.projectId);
    const [planRow] = await db
      .select()
      .from(visualInstallPlansTable)
      .where(
        and(
          eq(visualInstallPlansTable.planId, input.planId),
          eq(visualInstallPlansTable.userId, access.ownerId),
          eq(visualInstallPlansTable.projectId, access.projectId),
        ),
      )
      .limit(1);

    if (!planRow) {
      throw new Error(`Visual install plan '${input.planId}' not found for this project.`);
    }

    const stored = planRow.planSnapshot as unknown as {
      plan: VisualInstallPlan;
      resolvedAssets: Array<{
        asset_id: string;
        asset: NormalizedVisualAsset;
        files: Array<{
          target_path: string;
          content?: string;
          content_base64?: string;
          mime_type: string;
          is_binary: boolean;
        }>;
      }>;
    };

    const plan = stored.plan;
    if (!plan.can_apply) {
      throw new Error(
        `Visual install plan '${plan.plan_id}' is blocked: ${plan.block_reasons.join("; ")}`,
      );
    }

    const rootDir = await ensureWorkspace(access.ownerId, access.projectId);

    // Re-check disk conflicts at apply time
    const liveConflicts: string[] = [];
    for (const resolvedAsset of stored.resolvedAssets) {
      for (const file of resolvedAsset.files) {
        const safeTarget = assertSafeFoundryTargetPath(file.target_path);
        const abs = await assertWorkspacePath(rootDir, safeTarget, false);
        try {
          const stat = await fs.lstat(abs);
          if (stat.isFile()) {
            liveConflicts.push(safeTarget);
          }
        } catch {
          // file does not exist yet
        }
      }
    }

    if (liveConflicts.length > 0 && !input.overwriteConflicts) {
      throw new Error(
        `Cannot apply visual install plan due to existing-file conflict(s): ${liveConflicts.join(", ")}.`,
      );
    }

    const writtenFiles: string[] = [];
    const provenanceRecords: AssetProvenanceRecord[] = [];
    const noticeEntries: Array<{ asset: NormalizedVisualAsset; installedPaths: string[] }> = [];
    const now = new Date();

    for (const resolvedAsset of stored.resolvedAssets) {
      const licEval = evaluateLicenseForInstall(buildLicenseSnapshot(resolvedAsset.asset));
      if (!licEval.permitted) {
        throw new Error(licEval.reason || `License check rejected '${resolvedAsset.asset.asset_id}'.`);
      }

      const installedPathsForAsset: string[] = [];
      for (const file of resolvedAsset.files) {
        const safeTarget = assertSafeFoundryTargetPath(file.target_path);

        if (file.is_binary && file.content_base64) {
          const absTarget = await assertWorkspacePath(rootDir, safeTarget, false);
          await fs.mkdir(path.dirname(absTarget), { recursive: true });
          await assertWorkspacePath(rootDir, path.dirname(safeTarget), true);
          const rawBuf = Buffer.from(file.content_base64, "base64");
          await fs.writeFile(absTarget, rawBuf);
        } else {
          let content = file.content ?? "";
          if (safeTarget.endsWith(".svg")) {
            const clean = sanitizeSvgContent(content);
            if (!clean.ok) {
              throw new Error(`SVG sanitization failed on apply for '${safeTarget}': ${clean.error}`);
            }
            content = `${clean.sanitized}\n`;
          } else if (safeTarget.endsWith(".json") && resolvedAsset.asset.format === "lottie-json") {
            const check = validateLottieJson(content);
            if (!check.ok) {
              throw new Error(`Lottie validation failed on apply for '${safeTarget}': ${check.error}`);
            }
          }
          await writeWorkspaceFile(access.ownerId, access.projectId, safeTarget, content);
        }

        installedPathsForAsset.push(safeTarget);
        if (!writtenFiles.includes(safeTarget)) {
          writtenFiles.push(safeTarget);
        }
      }

      noticeEntries.push({
        asset: resolvedAsset.asset,
        installedPaths: installedPathsForAsset,
      });

      const provId = `prov_${randomUUID().slice(0, 14)}`;
      const provRecord: AssetProvenanceRecord = {
        id: provId,
        user_id: access.ownerId,
        project_id: access.projectId,
        session_id: input.sessionId?.trim() || plan.session_id,
        plan_id: plan.plan_id,
        asset_id: resolvedAsset.asset.asset_id,
        provider_id: resolvedAsset.asset.provider_id,
        title: resolvedAsset.asset.title,
        asset_type: resolvedAsset.asset.asset_type,
        creator: resolvedAsset.asset.creator,
        license_id: resolvedAsset.asset.license_id,
        license_url: resolvedAsset.asset.license_url,
        attribution_required: resolvedAsset.asset.attribution_required,
        source_url: resolvedAsset.asset.source_url,
        integrity_hash: resolvedAsset.asset.integrity_hash,
        installed_paths: installedPathsForAsset,
        intended_usage: plan.intended_usage,
        installed_at: now.toISOString(),
      };
      provenanceRecords.push(provRecord);

      await db.insert(visualAssetProvenanceTable).values({
        id: provId,
        userId: access.ownerId,
        projectId: access.projectId,
        sessionId: provRecord.session_id,
        planId: plan.plan_id,
        assetId: provRecord.asset_id,
        providerId: provRecord.provider_id,
        title: provRecord.title,
        assetType: provRecord.asset_type,
        creator: provRecord.creator,
        licenseId: provRecord.license_id,
        licenseUrl: provRecord.license_url,
        attributionRequired: provRecord.attribution_required,
        sourceUrl: provRecord.source_url,
        integrityHash: provRecord.integrity_hash,
        installedPaths: provRecord.installed_paths,
        intendedUsage: provRecord.intended_usage,
        installedAt: now,
      });
    }

    await this.upsertThirdPartyNotices(access.ownerId, access.projectId, noticeEntries);
    if (!writtenFiles.includes("THIRD_PARTY_NOTICES.md")) {
      writtenFiles.push("THIRD_PARTY_NOTICES.md");
    }

    await db
      .update(visualInstallPlansTable)
      .set({ status: "applied", appliedAt: now })
      .where(eq(visualInstallPlansTable.planId, plan.plan_id));

    await recordGovernanceAudit({
      userId: input.userId,
      workspaceId: access.workspaceId,
      action: "visual_foundry:apply_install",
      resourceType: "visual_install_plan",
      resourceId: plan.plan_id,
      status: "completed",
      metadata: {
        assetIds: plan.asset_ids,
        writtenFiles,
      },
    });

    return {
      ok: true,
      plan_id: plan.plan_id,
      written_files: writtenFiles,
      notices_updated: true,
      dependencies_to_install: plan.dependencies,
      provenance_records: provenanceRecords,
    };
  }

  async listProjectProvenance(userId: string, projectId: string): Promise<AssetProvenanceRecord[]> {
    const access = await this.requireWorkspaceRead(userId, projectId);
    const rows = await db
      .select()
      .from(visualAssetProvenanceTable)
      .where(
        and(
          eq(visualAssetProvenanceTable.userId, access.ownerId),
          eq(visualAssetProvenanceTable.projectId, access.projectId),
        ),
      )
      .orderBy(desc(visualAssetProvenanceTable.installedAt));

    return rows.map((r) => ({
      id: r.id,
      user_id: r.userId,
      project_id: r.projectId,
      session_id: r.sessionId ?? null,
      plan_id: r.planId ?? null,
      asset_id: r.assetId,
      provider_id: r.providerId,
      title: r.title,
      asset_type: r.assetType as VisualAssetType,
      creator: r.creator,
      license_id: r.licenseId,
      license_url: r.licenseUrl ?? null,
      attribution_required: r.attributionRequired ?? null,
      source_url: r.sourceUrl,
      integrity_hash: r.integrityHash ?? null,
      installed_paths: r.installedPaths ?? [],
      intended_usage: r.intendedUsage ?? null,
      installed_at: r.installedAt.toISOString(),
    }));
  }

  async buildErenVisualFoundryContext(input: {
    userId: string;
    projectId: string;
    sessionId?: string;
  }): Promise<string> {
    let brief: ProjectDesignBrief | null = null;
    let attachments: ProjectAttachment[] = [];
    let dna: ProjectDesignDna | null = null;
    try {
      [brief, attachments, dna] = await Promise.all([
        this.getDesignBrief(input.userId, input.projectId),
        this.listProjectAttachments(input.userId, input.projectId, input.sessionId),
        this.getDesignDna(input.userId, input.projectId).catch(() => null),
      ]);
    } catch {
      return "";
    }

    const hasExistingSystem = Boolean(dna?.existing_design_system?.preserved_existing_system);
    if (!brief && attachments.length === 0 && !hasExistingSystem && !dna?.visual_identity.design_style && !dna?.notes) {
      return "";
    }

    const lines: string[] = [
      `[COSMIC VISUAL FOUNDRY CONTEXT & DESIGN DNA — project '${input.projectId}']`,
    ];

    if (dna) {
      lines.push(
        `Design DNA Precedence: ${dna.source_precedence}${dna.user_locked_fields.length > 0 ? ` | Locked fields: ${dna.user_locked_fields.join(", ")}` : ""}`,
      );
      const idParts: string[] = [];
      if (dna.visual_identity.design_style) idParts.push(`Style: ${dna.visual_identity.design_style}`);
      if (dna.visual_identity.brand_personality) idParts.push(`Personality: ${dna.visual_identity.brand_personality}`);
      if (dna.visual_identity.visual_mood) idParts.push(`Mood: ${dna.visual_identity.visual_mood}`);
      if (idParts.length > 0) lines.push(`Identity: ${idParts.join(" | ")}`);
      lines.push(
        `Colors: primary=${dna.color_system.primary}, secondary=${dna.color_system.secondary}, accent=${dna.color_system.accent}, bg=${dna.color_system.background}, surface=${dna.color_system.surface}, text=${dna.color_system.text}`,
      );
      lines.push(
        `Typography: heading="${dna.typography.heading_font}", body="${dna.typography.body_font}", scale=${dna.typography.type_scale} | Geometry: radius=${dna.geometry.border_radius.md}, container=${dna.geometry.container_width}`,
      );
      lines.push(
        `Assets & Motion: icons="${dna.visual_assets.icon_family}", motion="${dna.motion_language.duration_base} ${dna.motion_language.easing}"`,
      );
      if (dna.existing_design_system?.preserved_existing_system) {
        const eds = dna.existing_design_system;
        lines.push(
          `Existing Workspace System Detected: framework=${eds.framework}${eds.has_tailwind ? " + Tailwind" : ""}${eds.css_files.length > 0 ? `, styles=[${eds.css_files.slice(0, 4).join(", ")}]` : ""}${eds.detected_fonts.length > 0 ? `, fonts=[${eds.detected_fonts.slice(0, 4).join(", ")}]` : ""}. Preserve existing architecture unless redesign is requested.`,
        );
      }
      if (dna.notes) {
        lines.push(`Design Notes: ${dna.notes}`);
      }
    } else if (brief) {
      const briefParts: string[] = [];
      if (brief.visual_style) briefParts.push(`Style: ${brief.visual_style}`);
      if (brief.brand_personality) briefParts.push(`Personality: ${brief.brand_personality}`);
      if (brief.color_palette.length > 0) briefParts.push(`Palette: ${brief.color_palette.join(", ")}`);
      if (brief.typography_direction) briefParts.push(`Typography: ${brief.typography_direction}`);
      if (brief.icon_style) briefParts.push(`Iconography: ${brief.icon_style}`);
      if (brief.motion_preference) briefParts.push(`Motion: ${brief.motion_preference}`);
      if (briefParts.length > 0) {
        lines.push(`Design Brief: ${briefParts.join(" | ")}`);
      }
    }

    if (attachments.length > 0) {
      lines.push(`Attached Visual Assets (${attachments.length}):`);
      for (const att of attachments.slice(0, 12)) {
        const usageNote = att.intended_usage ? ` — "${att.intended_usage}"` : "";
        lines.push(
          `- ${att.asset_id} [${att.asset.asset_type}, ${att.asset.license_id}] role="${att.intended_role}"${usageNote}`,
        );
      }
      lines.push(
        "Use list_attached_assets / get_visual_asset / plan_visual_install / apply_visual_install to inspect licenses and install attached assets safely.",
      );
    }

    let joined = lines.join("\n");
    if (joined.length > 3600) {
      joined = `${joined.slice(0, 3550)}\n[Truncated to keep Visual Foundry context compact]`;
    }
    return joined;
  }
}

export const visualFoundryService = new VisualFoundryService();
