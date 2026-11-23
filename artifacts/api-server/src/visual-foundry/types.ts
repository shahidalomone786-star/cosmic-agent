export type VisualAssetType =
  | "icon"
  | "illustration"
  | "animation"
  | "ui_component"
  | "section"
  | "font"
  | "background"
  | "model_3d"
  | "texture"
  | "hdri"
  | "image";

export type VisualCategoryId =
  | "all"
  | "icons"
  | "illustrations"
  | "animations"
  | "components"
  | "sections"
  | "typography"
  | "backgrounds"
  | "3d"
  | "uploads";

export type VisualLicensePolicy =
  | "any"
  | "commercial_safe"
  | "no_attribution"
  | "modifiable";

export interface VisualAssetDimensions {
  width?: number;
  height?: number;
}

export interface NormalizedVisualAsset {
  asset_id: string;
  provider_id: string;
  provider_asset_id: string;
  title: string;
  description: string;
  asset_type: VisualAssetType;
  category: VisualCategoryId;
  tags: string[];
  preview_url: string | null;
  preview_svg?: string | null;
  source_url: string;
  download_reference: string | null;
  format: string;
  dimensions: VisualAssetDimensions | null;
  framework_compatibility: string[];
  dependencies: string[];
  version: string | null;
  creator: string;
  license_id: string;
  license_url: string | null;
  attribution_required: boolean | null;
  commercial_use: boolean | null;
  modification_allowed: boolean | null;
  redistribution_allowed: boolean | null;
  license_verified_at: string | null;
  integrity_hash: string | null;
  metadata_updated_at: string;
  is_private_upload?: boolean;
  owner_id?: string | null;
  project_id?: string | null;
}

export interface LicenseSnapshot {
  asset_id: string;
  title: string;
  license_id: string;
  license_url: string | null;
  attribution_required: boolean | null;
  commercial_use: boolean | null;
  modification_allowed: boolean | null;
  redistribution_allowed: boolean | null;
  license_verified_at: string | null;
  attribution_text?: string | null;
}

export interface LicenseEvaluationResult {
  permitted: boolean;
  requires_attribution: boolean;
  warning: string | null;
  reason: string | null;
}

export interface DownloadableAssetFile {
  suggested_path: string;
  content?: string;
  content_base64?: string;
  mime_type: string;
  is_binary: boolean;
}

export interface AssetDependencySpec {
  name: string;
  version: string;
  dev?: boolean;
}

export interface AssetDownloadReference {
  asset_id: string;
  format: string;
  mime_type: string;
  files: DownloadableAssetFile[];
  dependencies: AssetDependencySpec[];
  env_vars?: string[];
  integrity_hash: string;
  usage_snippet?: string;
}

export interface ProviderStatusInfo {
  provider_id: string;
  name: string;
  kind: "external_api" | "registry" | "curated" | "user_upload";
  enabled: boolean;
  status: "healthy" | "degraded" | "rate_limited" | "disabled" | "unavailable";
  supported_types: VisualAssetType[];
  base_url: string | null;
  policy_notes: string;
  last_checked_at: string;
}

export interface ProviderSearchQuery {
  query: string;
  category?: VisualCategoryId;
  provider_ids?: string[];
  asset_types?: VisualAssetType[];
  framework?: string;
  style_tags?: string[];
  license_policy?: VisualLicensePolicy;
  sort?: "relevance" | "recent";
  page?: number;
  limit?: number;
  ownerId?: string;
  projectId?: string;
}

export interface ProviderSearchResult {
  provider_id: string;
  items: NormalizedVisualAsset[];
  status: "ok" | "rate_limited" | "error" | "disabled";
  error?: string;
  total_hint?: number;
}

export interface VisualProviderAdapter {
  readonly providerId: string;
  readonly name: string;
  readonly kind: "external_api" | "registry" | "curated" | "user_upload";
  readonly supportedTypes: VisualAssetType[];
  readonly enabled: boolean;
  readonly baseUrl: string | null;
  readonly policyNotes: string;

  search(query: string, filters?: Partial<ProviderSearchQuery>): Promise<ProviderSearchResult>;
  getAsset(
    providerAssetId: string,
    context?: { ownerId?: string; projectId?: string },
  ): Promise<NormalizedVisualAsset | null>;
  getLicense(
    providerAssetId: string,
    context?: { ownerId?: string; projectId?: string },
  ): Promise<LicenseSnapshot | null>;
  getDownloadReference(
    providerAssetId: string,
    context?: { ownerId?: string; projectId?: string },
  ): Promise<AssetDownloadReference | null>;
  getProviderStatus(): Promise<ProviderStatusInfo>;
}

export interface ProjectDesignBrief {
  user_id: string;
  project_id: string;
  visual_style: string;
  brand_personality: string;
  color_palette: string[];
  typography_direction: string;
  icon_style: string;
  motion_preference: string;
  layout_density: string;
  notes: string;
  design_dna?: Record<string, unknown> | null;
  updated_at: string;
}

export interface ProjectAttachment {
  id: string;
  user_id: string;
  project_id: string;
  session_id: string | null;
  asset_id: string;
  scope: "project" | "session";
  intended_role: string;
  intended_usage: string;
  asset: NormalizedVisualAsset;
  created_at: string;
  updated_at: string;
}

export interface VisualCollectionRecord {
  id: string;
  owner_id: string | null;
  kind: "curated" | "user";
  name: string;
  description: string;
  tags: string[];
  items: NormalizedVisualAsset[];
  created_at: string;
  updated_at: string;
}

export interface DetectedWorkspaceStack {
  framework: "nextjs" | "react" | "vite" | "node" | "static" | "unknown";
  has_typescript: boolean;
  has_tailwind: boolean;
  src_prefix: string;
  package_manager: "pnpm" | "npm" | "yarn" | "bun" | "unknown";
  installed_dependencies: Record<string, string>;
}

export interface VisualInstallPlannedFile {
  asset_id: string;
  target_path: string;
  exists: boolean;
  conflict: boolean;
  mime_type: string;
  is_binary: boolean;
  byte_size: number;
  sha256: string;
}

export interface VisualInstallPlannedDependency {
  name: string;
  version: string;
  installed_version: string | null;
  conflict: boolean;
  conflict_reason: string | null;
}

export interface VisualInstallPlan {
  plan_id: string;
  user_id: string;
  project_id: string;
  session_id: string | null;
  asset_ids: string[];
  intended_usage: string | null;
  detected_stack: DetectedWorkspaceStack;
  target_files: VisualInstallPlannedFile[];
  dependencies: VisualInstallPlannedDependency[];
  conflicts: Array<{
    target_path: string;
    asset_id: string;
    reason: string;
  }>;
  env_vars: string[];
  license_checks: Array<LicenseEvaluationResult & { asset_id: string; license_id: string }>;
  can_apply: boolean;
  block_reasons: string[];
  status: "planned" | "applied" | "blocked";
  created_at: string;
}

export interface AssetProvenanceRecord {
  id: string;
  user_id: string;
  project_id: string;
  session_id: string | null;
  plan_id: string | null;
  asset_id: string;
  provider_id: string;
  title: string;
  asset_type: VisualAssetType;
  creator: string;
  license_id: string;
  license_url: string | null;
  attribution_required: boolean | null;
  source_url: string;
  integrity_hash: string | null;
  installed_paths: string[];
  intended_usage: string | null;
  installed_at: string;
}
