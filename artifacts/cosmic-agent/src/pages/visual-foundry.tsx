import {
  type ChangeEvent,
  type FormEvent,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { Link, useLocation } from 'wouter';
import { AnimatedIcon, AppIcon } from '../icons';
import { LottiePlayer, type LottieJsonShape } from '../icons/lottie-player';
import { captureSessionFromResponse, withSessionInit } from '@/lib/session-token';
import { safeStorage } from '@/lib/safe-storage';

export interface VisualFoundryUser {
  id: string;
  email: string;
}

type AssetType =
  | 'icon'
  | 'illustration'
  | 'animation'
  | 'ui_component'
  | 'section'
  | 'font'
  | 'background'
  | 'model_3d'
  | 'texture'
  | 'hdri'
  | 'image';

type CategoryId =
  | 'all'
  | 'icons'
  | 'illustrations'
  | 'animations'
  | 'components'
  | 'sections'
  | 'typography'
  | 'backgrounds'
  | 'uploads';

type LicensePolicy = 'any' | 'commercial_safe' | 'no_attribution' | 'modifiable';
type FoundryTab = 'catalog' | 'favorites' | 'collections' | 'workspace';

export interface VisualAsset {
  asset_id: string;
  provider_id: string;
  provider_asset_id: string;
  title: string;
  description: string;
  asset_type: AssetType;
  category: string;
  tags: string[];
  preview_url: string | null;
  preview_svg?: string | null;
  source_url: string;
  download_reference: string | null;
  format: string;
  dimensions: { width?: number; height?: number } | null;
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
}

interface ProviderStatus {
  provider_id: string;
  name: string;
  kind: string;
  enabled: boolean;
  status: 'healthy' | 'degraded' | 'rate_limited' | 'disabled' | 'unavailable';
  supported_types: string[];
  policy_notes: string;
}

interface AssetDownloadRef {
  asset_id: string;
  format: string;
  mime_type: string;
  files: Array<{
    suggested_path: string;
    content?: string;
    content_base64?: string;
    mime_type: string;
    is_binary: boolean;
  }>;
  dependencies: Array<{ name: string; version: string; dev?: boolean }>;
  env_vars?: string[];
  integrity_hash: string;
  usage_snippet?: string;
}

interface AssetDetailResponse {
  asset: VisualAsset;
  license: {
    license_id: string;
    license_url: string | null;
    attribution_required: boolean | null;
    commercial_use: boolean | null;
    modification_allowed: boolean | null;
    attribution_text?: string | null;
  } | null;
  license_evaluation: {
    permitted: boolean;
    requires_attribution: boolean;
    warning: string | null;
    reason: string | null;
  };
  download_reference: AssetDownloadRef | null;
}

interface ProjectAttachment {
  id: string;
  project_id: string;
  session_id: string | null;
  asset_id: string;
  scope: 'project' | 'session';
  intended_role: string;
  intended_usage: string;
  asset: VisualAsset;
  created_at: string;
}

interface VisualCollection {
  id: string;
  owner_id: string | null;
  kind: 'curated' | 'user';
  name: string;
  description: string;
  tags: string[];
  items: VisualAsset[];
}

interface DesignBrief {
  visual_style: string;
  brand_personality: string;
  color_palette: string[];
  typography_direction: string;
  icon_style: string;
  motion_preference: string;
  layout_density: string;
  notes: string;
  updated_at?: string;
}

interface ExistingWorkspaceDesignSystem {
  detected_at: string;
  framework: string;
  has_tailwind: boolean;
  has_shadcn: boolean;
  css_files: string[];
  token_files: string[];
  detected_fonts: string[];
  css_variables: Record<string, string>;
  palette_hints: string[];
  preserved_existing_system: boolean;
}

interface ProjectDesignDna {
  version: 1;
  user_id: string;
  project_id: string;
  source_precedence: 'user' | 'existing_project' | 'eren_generated';
  user_locked_fields: string[];
  visual_identity: {
    design_style: string;
    brand_personality: string;
    visual_mood: string;
    target_audience: string;
    reference_websites: string[];
    attached_visual_references: string[];
  };
  color_system: {
    primary: string;
    secondary: string;
    accent: string;
    background: string;
    surface: string;
    text: string;
    muted_text: string;
    border: string;
    semantic: {
      success: string;
      warning: string;
      error: string;
      info: string;
    };
    gradients: string[];
  };
  typography: {
    display_font: string;
    heading_font: string;
    body_font: string;
    mono_font: string;
    font_weights: number[];
    type_scale: string;
    line_heights: { heading: string; body: string };
    letter_spacing: { heading: string; body: string };
  };
  geometry: {
    spacing_scale: string;
    border_radius: { sm: string; md: string; lg: string };
    container_width: string;
    grid_system: string;
    component_proportions: string;
    shadows: { subtle: string; elevated: string };
  };
  visual_assets: {
    icon_family: string;
    illustration_style: string;
    animation_style: string;
    attached_asset_ids: string[];
    backgrounds_and_textures: string[];
  };
  motion_language: {
    duration_fast: string;
    duration_base: string;
    easing: string;
    hover_behavior: string;
    scroll_interactions: string;
    page_transitions: string;
    loading_states: string;
    reduced_motion_supported: boolean;
  };
  existing_design_system: ExistingWorkspaceDesignSystem | null;
  notes: string;
  updated_at: string;
}

interface ProvenanceRecord {
  id: string;
  asset_id: string;
  provider_id: string;
  title: string;
  asset_type: string;
  creator: string;
  license_id: string;
  attribution_required: boolean | null;
  installed_paths: string[];
  intended_usage: string | null;
  installed_at: string;
}

interface InstallPlanPreview {
  plan_id: string;
  detected_stack: {
    framework: string;
    has_typescript: boolean;
    has_tailwind: boolean;
    package_manager: string;
  };
  target_files: Array<{
    asset_id: string;
    target_path: string;
    exists: boolean;
    conflict: boolean;
    byte_size: number;
  }>;
  dependencies: Array<{
    name: string;
    version: string;
    installed_version: string | null;
    conflict: boolean;
    conflict_reason: string | null;
  }>;
  conflicts: Array<{ target_path: string; reason: string }>;
  env_vars: string[];
  can_apply: boolean;
  block_reasons: string[];
}

const CATEGORIES: Array<{ id: CategoryId; label: string }> = [
  { id: 'all', label: 'All Assets' },
  { id: 'icons', label: 'Icons' },
  { id: 'sections', label: 'Sections' },
  { id: 'components', label: 'UI Components' },
  { id: 'typography', label: 'Typography' },
  { id: 'animations', label: 'Animations' },
  { id: 'illustrations', label: 'Illustrations' },
  { id: 'backgrounds', label: 'Backgrounds' },
  { id: 'uploads', label: 'Uploads' },
];

const PROVIDERS = [
  { id: '', label: 'All Providers' },
  { id: 'iconify', label: 'Iconify' },
  { id: 'shadcn', label: 'shadcn Registry' },
  { id: 'google_fonts', label: 'Google Fonts' },
  { id: 'openverse', label: 'Openverse' },
  { id: 'cosmic_curated', label: 'Cosmic Curated' },
  { id: 'user_upload', label: 'Private Uploads' },
];

async function foundryJson<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, withSessionInit(options));
  const raw = await response.text();
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
  } catch {
    parsed = null;
  }
  captureSessionFromResponse(url, response, parsed);
  if (!response.ok) {
    const message =
      parsed && typeof parsed.error === 'string'
        ? parsed.error
        : raw || `Request failed (${response.status}).`;
    throw new Error(message);
  }
  return parsed as T;
}

function svgToSafeDataUri(svg: string, isLight: boolean): string | null {
  const trimmed = svg.trim();
  if (!trimmed.toLowerCase().startsWith('<svg')) return null;
  const ink = isLight ? '#18181b' : '#e8e8ea';
  const resolved = trimmed.replaceAll('currentColor', ink);
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(resolved)}`;
}

function getLicenseSummary(asset: VisualAsset): {
  tone: 'ok' | 'warn' | 'blocked';
  label: string;
} {
  const id = (asset.license_id || 'unknown').trim();
  if (!id || id.toLowerCase() === 'unknown') {
    return { tone: 'blocked', label: 'Unknown license · Install blocked' };
  }
  if (asset.commercial_use === false) {
    return { tone: 'blocked', label: `${id} · Non-commercial` };
  }
  if (asset.attribution_required) {
    return { tone: 'warn', label: `${id} · Attribution required` };
  }
  return { tone: 'ok', label: `${id} · Commercial safe` };
}

function formatAssetTypeLabel(type: string): string {
  switch (type) {
    case 'ui_component':
      return 'Component';
    case 'animation':
      return 'Lottie';
    case 'section':
      return 'Section';
    case 'font':
      return 'Font';
    case 'background':
      return 'Background';
    case 'illustration':
      return 'Illustration';
    case 'icon':
      return 'Icon';
    default:
      return type.replaceAll('_', ' ');
  }
}

function GoogleFontSpecimen({ asset, large = false }: { asset: VisualAsset; large?: boolean }) {
  useEffect(() => {
    if (asset.asset_type !== 'font' || !asset.download_reference) return;
    if (!asset.download_reference.startsWith('https://fonts.googleapis.com/css2?')) return;
    const id = `vf-gf-${asset.provider_asset_id.replace(/[^a-z0-9_-]/gi, '-')}`;
    if (document.getElementById(id)) return;
    const link = document.createElement('link');
    link.id = id;
    link.rel = 'stylesheet';
    link.href = asset.download_reference;
    document.head.appendChild(link);
  }, [asset.asset_type, asset.download_reference, asset.provider_asset_id]);

  return (
    <div
      className={`vf-font-specimen ${large ? 'is-large' : ''}`}
      style={{ fontFamily: `'${asset.title.replace(/'/g, '')}', var(--font-display)` }}
    >
      <span className="vf-font-glyphs">{large ? 'Ag Bb Cc 123' : 'Aa Bb Cc'}</span>
      <small className="vf-font-sample">
        {large
          ? 'The quick brown fox jumps over cosmic architecture.'
          : asset.title}
      </small>
    </div>
  );
}

function AssetSpecimen({
  asset,
  isLight,
  lottieData,
  large = false,
}: {
  asset: VisualAsset;
  isLight: boolean;
  lottieData?: LottieJsonShape | null;
  large?: boolean;
}) {
  if (asset.asset_type === 'font') {
    return <GoogleFontSpecimen asset={asset} large={large} />;
  }

  if (asset.asset_type === 'animation' && lottieData) {
    return (
      <div className="vf-lottie-box">
        <LottiePlayer
          animationData={lottieData}
          size={large ? 84 : 48}
          mode="loop"
          continuous
          label={asset.title}
        />
      </div>
    );
  }

  if (asset.preview_svg) {
    const uri = svgToSafeDataUri(asset.preview_svg, isLight);
    if (uri) {
      return (
        <img
          src={uri}
          alt={asset.title}
          className={`vf-specimen-svg ${asset.asset_type === 'icon' ? 'is-icon' : 'is-graphic'} ${large ? 'is-large' : ''}`}
        />
      );
    }
  }

  if (asset.preview_url) {
    return (
      <img
        src={asset.preview_url}
        alt={asset.title}
        loading="lazy"
        className={`vf-specimen-img ${asset.asset_type === 'icon' ? 'is-icon' : ''} ${large ? 'is-large' : ''}`}
      />
    );
  }

  return (
    <div className="vf-specimen-placeholder">
      <AppIcon
        name={
          asset.asset_type === 'ui_component'
            ? 'chrome.boxes'
            : asset.asset_type === 'section'
              ? 'chrome.layers3'
              : asset.asset_type === 'animation'
                ? 'chrome.sparkles'
                : 'chrome.image'
        }
        size={large ? 36 : 24}
      />
      <span>{formatAssetTypeLabel(asset.asset_type)} · {asset.format.toUpperCase()}</span>
    </div>
  );
}

export default function VisualFoundryPage({ user }: { user: VisualFoundryUser }) {
  const [, setLocation] = useLocation();
  const initialParams = useMemo(() => new URLSearchParams(window.location.search), []);
  const [projectId] = useState<string>(
    () =>
      initialParams.get('projectId') ||
      safeStorage.get(`cosmic:${user.id}:project`) ||
      'default',
  );
  const [isLightTheme, setIsLightTheme] = useState<boolean>(
    () => document.documentElement.dataset.theme === 'light',
  );

  useEffect(() => {
    const observer = new MutationObserver(() => {
      setIsLightTheme(document.documentElement.dataset.theme === 'light');
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    return () => observer.disconnect();
  }, []);

  const [tab, setTab] = useState<FoundryTab>('catalog');
  const [query, setQuery] = useState('');
  const [submittedQuery, setSubmittedQuery] = useState('');
  const [category, setCategory] = useState<CategoryId>('all');
  const [providerFilter, setProviderFilter] = useState('');
  const [frameworkFilter, setFrameworkFilter] = useState('');
  const [licensePolicy, setLicensePolicy] = useState<LicensePolicy>('any');
  const [sort, setSort] = useState<'relevance' | 'recent'>('relevance');
  const [page, setPage] = useState(1);

  const [providers, setProviders] = useState<ProviderStatus[]>([]);
  const [providerNotices, setProviderNotices] = useState<
    Array<{ provider_id: string; status: string; error?: string }>
  >([]);
  const [assets, setAssets] = useState<VisualAsset[]>([]);
  const [totalHint, setTotalHint] = useState(0);
  const [loadingCatalog, setLoadingCatalog] = useState(true);
  const [catalogError, setCatalogError] = useState<string | null>(null);

  const [favorites, setFavorites] = useState<VisualAsset[]>([]);
  const [curatedCollections, setCuratedCollections] = useState<VisualCollection[]>([]);
  const [userCollections, setUserCollections] = useState<VisualCollection[]>([]);
  const [attachments, setAttachments] = useState<ProjectAttachment[]>([]);
  const [provenance, setProvenance] = useState<ProvenanceRecord[]>([]);
  const [designBrief, setDesignBrief] = useState<DesignBrief>({
    visual_style: '',
    brand_personality: '',
    color_palette: [],
    typography_direction: '',
    icon_style: '',
    motion_preference: 'subtle',
    layout_density: 'balanced',
    notes: '',
  });
  const [paletteInput, setPaletteInput] = useState('');
  const [savingBrief, setSavingBrief] = useState(false);
  const [designDna, setDesignDna] = useState<ProjectDesignDna | null>(null);
  const [lockedFields, setLockedFields] = useState<string[]>([]);
  const [referenceWebsitesInput, setReferenceWebsitesInput] = useState('');
  const [savingDna, setSavingDna] = useState(false);

  // Selected asset drawer & inspection
  const [selectedAsset, setSelectedAsset] = useState<VisualAsset | null>(null);
  const [assetDetail, setAssetDetail] = useState<AssetDetailResponse | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailLottie, setDetailLottie] = useState<LottieJsonShape | null>(null);
  const [attachRole, setAttachRole] = useState('');
  const [attachUsage, setAttachUsage] = useState('');
  const [attaching, setAttaching] = useState(false);
  const [selectedCollectionId, setSelectedCollectionId] = useState('');
  const [planPreview, setPlanPreview] = useState<InstallPlanPreview | null>(null);
  const [planningPreview, setPlanningPreview] = useState(false);

  // Collections create form
  const [newCollectionName, setNewCollectionName] = useState('');
  const [newCollectionDesc, setNewCollectionDesc] = useState('');
  const [creatingCollection, setCreatingCollection] = useState(false);

  // Private upload form
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadTitle, setUploadTitle] = useState('');
  const [uploadDesc, setUploadDesc] = useState('');
  const [uploadLicense, setUploadLicense] = useState('Proprietary');
  const [uploading, setUploading] = useState(false);

  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  const notify = useCallback((tone: 'ok' | 'err', text: string) => {
    setFeedback({ tone, text });
  }, []);

  const favoriteIds = useMemo(
    () => new Set(favorites.map((item) => item.asset_id)),
    [favorites],
  );
  const attachedAssetIds = useMemo(
    () => new Set(attachments.map((item) => item.asset_id)),
    [attachments],
  );

  const loadWorkspaceData = useCallback(async () => {
    try {
      const [provRes, favRes, colRes, attRes, briefRes, provenRes, dnaRes] = await Promise.all([
        foundryJson<{ providers: ProviderStatus[] }>('/api/visual-foundry/providers'),
        foundryJson<{ favorites: VisualAsset[] }>('/api/visual-foundry/favorites'),
        foundryJson<{ curated: VisualCollection[]; user: VisualCollection[] }>(
          '/api/visual-foundry/collections',
        ),
        foundryJson<{ attachments: ProjectAttachment[] }>(
          `/api/visual-foundry/projects/${encodeURIComponent(projectId)}/attachments`,
        ),
        foundryJson<{ design_brief: DesignBrief }>(
          `/api/visual-foundry/projects/${encodeURIComponent(projectId)}/design-brief`,
        ),
        foundryJson<{ provenance: ProvenanceRecord[] }>(
          `/api/visual-foundry/projects/${encodeURIComponent(projectId)}/provenance`,
        ),
        foundryJson<{ design_dna: ProjectDesignDna }>(
          `/api/visual-foundry/projects/${encodeURIComponent(projectId)}/design-dna`,
        ).catch(() => ({ design_dna: null as ProjectDesignDna | null })),
      ]);
      setProviders(provRes.providers ?? []);
      setFavorites(favRes.favorites ?? []);
      setCuratedCollections(colRes.curated ?? []);
      setUserCollections(colRes.user ?? []);
      if (colRes.user?.length && !selectedCollectionId) {
        setSelectedCollectionId(colRes.user[0].id);
      }
      setAttachments(attRes.attachments ?? []);
      if (briefRes.design_brief) {
        setDesignBrief(briefRes.design_brief);
        setPaletteInput((briefRes.design_brief.color_palette ?? []).join(', '));
      }
      if (dnaRes.design_dna) {
        setDesignDna(dnaRes.design_dna);
        setLockedFields(dnaRes.design_dna.user_locked_fields ?? []);
        setReferenceWebsitesInput((dnaRes.design_dna.visual_identity.reference_websites ?? []).join(', '));
      }
      setProvenance(provenRes.provenance ?? []);
    } catch {
      // Non-fatal on partial mount
    }
  }, [projectId, selectedCollectionId]);

  useEffect(() => {
    void loadWorkspaceData();
  }, [loadWorkspaceData]);

  const fetchCatalog = useCallback(async () => {
    setLoadingCatalog(true);
    setCatalogError(null);
    try {
      const params = new URLSearchParams();
      if (submittedQuery.trim()) params.set('q', submittedQuery.trim());
      params.set('category', category);
      if (providerFilter) params.set('providers', providerFilter);
      if (frameworkFilter) params.set('framework', frameworkFilter);
      if (licensePolicy !== 'any') params.set('license', licensePolicy);
      params.set('sort', sort);
      params.set('page', String(page));
      params.set('limit', '18');
      params.set('projectId', projectId);

      const res = await foundryJson<{
        items: VisualAsset[];
        total_hint: number;
        provider_statuses: Array<{ provider_id: string; status: string; error?: string }>;
      }>(`/api/visual-foundry/search?${params.toString()}`);

      setAssets(res.items ?? []);
      setTotalHint(res.total_hint ?? res.items?.length ?? 0);
      setProviderNotices(res.provider_statuses ?? []);
    } catch (err) {
      setCatalogError(err instanceof Error ? err.message : 'Failed to load catalog.');
    } finally {
      setLoadingCatalog(false);
    }
  }, [submittedQuery, category, providerFilter, frameworkFilter, licensePolicy, sort, page, projectId]);

  useEffect(() => {
    void fetchCatalog();
  }, [fetchCatalog]);

  const openAssetDetail = async (asset: VisualAsset) => {
    setSelectedAsset(asset);
    setAssetDetail(null);
    setDetailLottie(null);
    setPlanPreview(null);
    setAttachRole(formatAssetTypeLabel(asset.asset_type));
    setAttachUsage('');
    setLoadingDetail(true);
    try {
      const res = await foundryJson<AssetDetailResponse>(
        `/api/visual-foundry/assets/${encodeURIComponent(asset.asset_id)}?projectId=${encodeURIComponent(projectId)}`,
      );
      setAssetDetail(res);
      if (
        res.asset.asset_type === 'animation' &&
        res.download_reference?.files?.[0]?.content
      ) {
        try {
          setDetailLottie(
            JSON.parse(res.download_reference.files[0].content) as LottieJsonShape,
          );
        } catch {
          setDetailLottie(null);
        }
      }
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Could not load asset details.');
    } finally {
      setLoadingDetail(false);
    }
  };

  const toggleFavorite = async (asset: VisualAsset) => {
    const isFav = favoriteIds.has(asset.asset_id);
    try {
      if (isFav) {
        await foundryJson(
          `/api/visual-foundry/favorites/${encodeURIComponent(asset.asset_id)}`,
          { method: 'DELETE' },
        );
        setFavorites((cur) => cur.filter((item) => item.asset_id !== asset.asset_id));
        notify('ok', `Removed '${asset.title}' from favorites.`);
      } else {
        await foundryJson('/api/visual-foundry/favorites', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ assetId: asset.asset_id, assetSnapshot: asset }),
        });
        setFavorites((cur) => [asset, ...cur.filter((i) => i.asset_id !== asset.asset_id)]);
        notify('ok', `Saved '${asset.title}' to favorites.`);
      }
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Could not update favorites.');
    }
  };

  const attachAsset = async (
    asset: VisualAsset,
    options?: { launchEren?: boolean },
  ) => {
    setAttaching(true);
    try {
      const res = await foundryJson<{ attachment: ProjectAttachment }>(
        `/api/visual-foundry/projects/${encodeURIComponent(projectId)}/attachments`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            assetId: asset.asset_id,
            intendedRole: attachRole.trim() || formatAssetTypeLabel(asset.asset_type),
            intendedUsage:
              attachUsage.trim() || `Integrate ${asset.title} (${asset.asset_id}) safely.`,
            assetSnapshot: asset,
          }),
        },
      );
      setAttachments((cur) => [
        res.attachment,
        ...cur.filter((a) => a.asset_id !== asset.asset_id),
      ]);
      notify('ok', `Attached '${asset.title}' to Eren context (0 project files written).`);
      if (options?.launchEren) {
        setLocation(
          `/?projectId=${encodeURIComponent(projectId)}&mode=eren&useVisualAsset=${encodeURIComponent(asset.asset_id)}`,
        );
      }
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Could not attach asset.');
    } finally {
      setAttaching(false);
    }
  };

  const detachAttachment = async (attachmentId: string) => {
    try {
      await foundryJson(
        `/api/visual-foundry/projects/${encodeURIComponent(projectId)}/attachments/${encodeURIComponent(attachmentId)}`,
        { method: 'DELETE' },
      );
      setAttachments((cur) => cur.filter((a) => a.id !== attachmentId));
      notify('ok', 'Detached asset from project context.');
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Could not detach asset.');
    }
  };

  const previewInstallPlan = async (asset: VisualAsset) => {
    setPlanningPreview(true);
    setPlanPreview(null);
    try {
      const res = await foundryJson<{ plan: InstallPlanPreview }>(
        `/api/visual-foundry/projects/${encodeURIComponent(projectId)}/plans`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            assetIds: [asset.asset_id],
            intendedUsage: attachUsage.trim() || `Integrate ${asset.title}`,
          }),
        },
      );
      setPlanPreview(res.plan);
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Could not generate install plan.');
    } finally {
      setPlanningPreview(false);
    }
  };

  const handleSaveDesignBrief = async (e: FormEvent) => {
    e.preventDefault();
    setSavingBrief(true);
    try {
      const palette = paletteInput
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await foundryJson<{ design_brief: DesignBrief }>(
        `/api/visual-foundry/projects/${encodeURIComponent(projectId)}/design-brief`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...designBrief,
            color_palette: palette,
          }),
        },
      );
      setDesignBrief(res.design_brief);
      const dnaRes = await foundryJson<{ design_dna: ProjectDesignDna }>(
        `/api/visual-foundry/projects/${encodeURIComponent(projectId)}/design-dna`,
      ).catch(() => null);
      if (dnaRes?.design_dna) {
        setDesignDna(dnaRes.design_dna);
        setLockedFields(dnaRes.design_dna.user_locked_fields ?? []);
      }
      notify('ok', 'Saved project Design Brief & synced Design DNA for Eren.');
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Could not save design brief.');
    } finally {
      setSavingBrief(false);
    }
  };

  const toggleLockField = (fieldPath: string) => {
    setLockedFields((prev) =>
      prev.includes(fieldPath) ? prev.filter((f) => f !== fieldPath) : [...prev, fieldPath],
    );
  };

  const handleSaveDesignDna = async (e: FormEvent) => {
    e.preventDefault();
    if (!designDna) return;
    setSavingDna(true);
    try {
      const refs = referenceWebsitesInput
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await foundryJson<{ design_dna: ProjectDesignDna }>(
        `/api/visual-foundry/projects/${encodeURIComponent(projectId)}/design-dna`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            visual_identity: {
              ...designDna.visual_identity,
              reference_websites: refs,
            },
            color_system: designDna.color_system,
            typography: designDna.typography,
            geometry: designDna.geometry,
            visual_assets: designDna.visual_assets,
            motion_language: designDna.motion_language,
            notes: designDna.notes,
            user_locked_fields: lockedFields,
            lock_fields: lockedFields,
          }),
        },
      );
      setDesignDna(res.design_dna);
      setLockedFields(res.design_dna.user_locked_fields ?? []);
      notify('ok', `Saved Design DNA (${res.design_dna.user_locked_fields.length} locked field(s) protected).`);
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Could not save Design DNA.');
    } finally {
      setSavingDna(false);
    }
  };

  const handleCreateCollection = async (e: FormEvent) => {
    e.preventDefault();
    if (!newCollectionName.trim()) return;
    setCreatingCollection(true);
    try {
      const res = await foundryJson<{ collection: VisualCollection }>(
        '/api/visual-foundry/collections',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: newCollectionName.trim(),
            description: newCollectionDesc.trim(),
          }),
        },
      );
      setUserCollections((cur) => [res.collection, ...cur]);
      setSelectedCollectionId(res.collection.id);
      setNewCollectionName('');
      setNewCollectionDesc('');
      notify('ok', `Created collection '${res.collection.name}'.`);
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Could not create collection.');
    } finally {
      setCreatingCollection(false);
    }
  };

  const addAssetToSelectedCollection = async (asset: VisualAsset) => {
    if (!selectedCollectionId) {
      notify('err', 'Create a user collection first.');
      return;
    }
    try {
      const res = await foundryJson<{ collectionId: string; asset: VisualAsset }>(
        `/api/visual-foundry/collections/${encodeURIComponent(selectedCollectionId)}/items`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ assetId: asset.asset_id, assetSnapshot: asset }),
        },
      );
      const targetName =
        userCollections.find((c) => c.id === res.collectionId)?.name ?? 'collection';
      setUserCollections((cur) =>
        cur.map((c) =>
          c.id === res.collectionId
            ? {
                ...c,
                items: [res.asset, ...c.items.filter((i) => i.asset_id !== res.asset.asset_id)],
              }
            : c,
        ),
      );
      notify('ok', `Added '${asset.title}' to '${targetName}'.`);
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Could not add to collection.');
    }
  };

  const handleDeleteCollection = async (collectionId: string) => {
    try {
      await foundryJson(
        `/api/visual-foundry/collections/${encodeURIComponent(collectionId)}`,
        { method: 'DELETE' },
      );
      setUserCollections((cur) => cur.filter((c) => c.id !== collectionId));
      notify('ok', 'Deleted collection.');
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Could not delete collection.');
    }
  };

  const handleUploadSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!uploadFile) {
      notify('err', 'Choose an SVG, Lottie JSON, PNG, JPG, or WEBP file.');
      return;
    }
    setUploading(true);
    try {
      const buffer = await uploadFile.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      let binary = '';
      for (let i = 0; i < bytes.length; i += 1) {
        binary += String.fromCharCode(bytes[i]);
      }
      const contentBase64 = btoa(binary);
      const res = await foundryJson<{ asset: VisualAsset }>(
        `/api/visual-foundry/projects/${encodeURIComponent(projectId)}/uploads`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            filename: uploadFile.name,
            title: uploadTitle.trim() || uploadFile.name,
            description: uploadDesc.trim(),
            licenseId: uploadLicense.trim() || 'Proprietary',
            contentBase64,
          }),
        },
      );
      setUploadFile(null);
      setUploadTitle('');
      setUploadDesc('');
      notify('ok', `Uploaded '${res.asset.title}' privately to project '${projectId}'.`);
      setCategory('uploads');
      setTab('catalog');
      void fetchCatalog();
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Upload rejected.');
    } finally {
      setUploading(false);
    }
  };

  const handleSearchSubmit = (e: FormEvent) => {
    e.preventDefault();
    setPage(1);
    setSubmittedQuery(query);
  };

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0] ?? null;
    setUploadFile(f);
    if (f && !uploadTitle) {
      setUploadTitle(f.name.replace(/\.[^.]+$/, ''));
    }
  };

  return (
    <div className="vf-shell" data-testid="page-visual-foundry">
      <header className="vf-header">
        <div className="vf-header-left">
          <Link
            href={`/?projectId=${encodeURIComponent(projectId)}`}
            className="vf-back-link"
            data-testid="link-foundry-back"
          >
            <AppIcon name="chrome.back" size={15} />
            <span>Workspace</span>
          </Link>
          <div className="vf-title-group">
            <div className="vf-kicker">
              <AppIcon name="chrome.aperture" size={12} />
              <span>Cosmic Visual Foundry · Project {projectId}</span>
            </div>
            <h1>Visual Asset Ecosystem</h1>
          </div>
        </div>

        <nav className="vf-main-tabs" aria-label="Visual Foundry sections">
          <button
            type="button"
            className={`vf-main-tab ${tab === 'catalog' ? 'is-active' : ''}`}
            onClick={() => setTab('catalog')}
            data-testid="tab-vf-catalog"
          >
            <AppIcon name="chrome.search" size={14} />
            <span>Catalog</span>
          </button>
          <button
            type="button"
            className={`vf-main-tab ${tab === 'favorites' ? 'is-active' : ''}`}
            onClick={() => setTab('favorites')}
            data-testid="tab-vf-favorites"
          >
            <AppIcon name="chrome.star" size={14} />
            <span>Favorites</span>
            <span className="vf-tab-count">{favorites.length}</span>
          </button>
          <button
            type="button"
            className={`vf-main-tab ${tab === 'collections' ? 'is-active' : ''}`}
            onClick={() => setTab('collections')}
            data-testid="tab-vf-collections"
          >
            <AppIcon name="chrome.bookmark" size={14} />
            <span>Collections</span>
            <span className="vf-tab-count">
              {curatedCollections.length + userCollections.length}
            </span>
          </button>
          <button
            type="button"
            className={`vf-main-tab ${tab === 'workspace' ? 'is-active' : ''}`}
            onClick={() => setTab('workspace')}
            data-testid="tab-vf-workspace"
          >
            <AppIcon name="chrome.layers3" size={14} />
            <span>Project &amp; DNA</span>
            <span className="vf-tab-count">{attachments.length}</span>
          </button>
        </nav>
      </header>

      {feedback && (
        <div
          className={`vf-feedback ${feedback.tone === 'err' ? 'is-error' : 'is-ok'}`}
          role="status"
        >
          <AppIcon
            name={feedback.tone === 'err' ? 'states.error' : 'chrome.checkCircle'}
            size={14}
          />
          <span>{feedback.text}</span>
          <button
            type="button"
            className="vf-feedback-dismiss"
            onClick={() => setFeedback(null)}
            aria-label="Dismiss notice"
          >
            <AppIcon name="chrome.close" size={12} />
          </button>
        </div>
      )}

      <main className="vf-main">
        {tab === 'catalog' && (
          <section className="vf-catalog-section">
            <div className="vf-controls-card">
              <form className="vf-search-bar" onSubmit={handleSearchSubmit}>
                <div className="vf-search-input-wrap">
                  <AppIcon name="chrome.search" size={15} />
                  <input
                    type="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Search icons (lucide, home), shadcn components, Google Fonts, Openverse photography, Lottie, sections…"
                    aria-label="Search visual assets"
                    data-testid="input-vf-search"
                  />
                </div>
                <button type="submit" className="vf-primary-btn" data-testid="button-vf-search">
                  Search Catalog
                </button>
              </form>

              <div className="vf-category-strip" role="tablist" aria-label="Asset categories">
                {CATEGORIES.map((cat) => (
                  <button
                    key={cat.id}
                    type="button"
                    role="tab"
                    aria-selected={category === cat.id}
                    className={`vf-cat-btn ${category === cat.id ? 'is-active' : ''}`}
                    onClick={() => {
                      setCategory(cat.id);
                      setPage(1);
                    }}
                    data-testid={`cat-vf-${cat.id}`}
                  >
                    {cat.label}
                  </button>
                ))}
              </div>

              <div className="vf-filter-row">
                <label className="vf-filter-field">
                  <span>Provider</span>
                  <select
                    value={providerFilter}
                    onChange={(e) => {
                      setProviderFilter(e.target.value);
                      setPage(1);
                    }}
                    aria-label="Filter by provider"
                  >
                    {PROVIDERS.map((p) => (
                      <option key={p.id || 'all'} value={p.id}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="vf-filter-field">
                  <span>License Policy</span>
                  <select
                    value={licensePolicy}
                    onChange={(e) => {
                      setLicensePolicy(e.target.value as LicensePolicy);
                      setPage(1);
                    }}
                    aria-label="Filter by license"
                  >
                    <option value="any">Any License (Verified &amp; Explicit)</option>
                    <option value="commercial_safe">Commercial Safe Only</option>
                    <option value="no_attribution">No Attribution Required</option>
                    <option value="modifiable">Modifiable</option>
                  </select>
                </label>

                <label className="vf-filter-field">
                  <span>Framework</span>
                  <select
                    value={frameworkFilter}
                    onChange={(e) => {
                      setFrameworkFilter(e.target.value);
                      setPage(1);
                    }}
                    aria-label="Filter by framework"
                  >
                    <option value="">All Frameworks</option>
                    <option value="react">React</option>
                    <option value="nextjs">Next.js</option>
                    <option value="vite">Vite</option>
                    <option value="html">HTML / CSS</option>
                  </select>
                </label>

                <label className="vf-filter-field">
                  <span>Sort</span>
                  <select
                    value={sort}
                    onChange={(e) => setSort(e.target.value as 'relevance' | 'recent')}
                    aria-label="Sort results"
                  >
                    <option value="relevance">Relevance</option>
                    <option value="recent">Recently Updated</option>
                  </select>
                </label>
              </div>

              <div className="vf-provider-strip" aria-label="Provider health">
                {providers.map((prov) => {
                  const runtimeNotice = providerNotices.find(
                    (n) => n.provider_id === prov.provider_id,
                  );
                  const stateText = runtimeNotice?.status === 'rate_limited'
                    ? 'rate-limited'
                    : runtimeNotice?.status === 'error'
                      ? 'degraded'
                      : prov.enabled
                        ? prov.status
                        : 'disabled (stub)';
                  return (
                    <span
                      key={prov.provider_id}
                      className={`vf-provider-meta ${!prov.enabled ? 'is-disabled' : stateText === 'rate_limited' || stateText === 'degraded' ? 'is-warn' : 'is-ready'}`}
                      title={prov.policy_notes}
                    >
                      <i className="vf-status-dot" />
                      {prov.name} · {stateText}
                    </span>
                  );
                })}
              </div>
            </div>

            {catalogError ? (
              <div className="vf-state-panel is-error">
                <AppIcon name="states.error" size={18} />
                <div>
                  <strong>Catalog search failed</strong>
                  <p>{catalogError}</p>
                </div>
                <button type="button" className="vf-secondary-btn" onClick={() => void fetchCatalog()}>
                  Retry
                </button>
              </div>
            ) : loadingCatalog ? (
              <div className="vf-grid" aria-busy="true">
                {Array.from({ length: 8 }).map((_, idx) => (
                  <div key={idx} className="vf-card vf-skeleton" />
                ))}
              </div>
            ) : assets.length === 0 ? (
              <div className="vf-state-panel is-empty">
                <AppIcon name="empty.default" size={20} />
                <div>
                  <strong>No matching assets found</strong>
                  <p>Try clearing filters or searching another term like &quot;home&quot;, &quot;button&quot;, &quot;inter&quot;, or &quot;hero&quot;.</p>
                </div>
              </div>
            ) : (
              <>
                <div className="vf-results-meta">
                  <span>
                    Showing <strong>{assets.length}</strong> assets
                    {totalHint > assets.length ? ` (of ~${totalHint.toLocaleString()})` : ''} · Page {page}
                  </span>
                  <span>Workflow: Discover → Preview → Attach → Plan → Integrate → Verify</span>
                </div>

                <div className="vf-grid" data-testid="vf-asset-grid">
                  {assets.map((asset) => {
                    const isFav = favoriteIds.has(asset.asset_id);
                    const isAttached = attachedAssetIds.has(asset.asset_id);
                    const lic = getLicenseSummary(asset);
                    return (
                      <article
                        key={asset.asset_id}
                        className={`vf-card ${isAttached ? 'is-attached' : ''}`}
                        data-testid={`vf-card-${asset.asset_id}`}
                      >
                        <button
                          type="button"
                          className="vf-card-preview"
                          onClick={() => void openAssetDetail(asset)}
                          aria-label={`Inspect ${asset.title}`}
                        >
                          <AssetSpecimen asset={asset} isLight={isLightTheme} />
                        </button>

                        <div className="vf-card-body">
                          <div className="vf-card-title-row">
                            <button
                              type="button"
                              className="vf-card-title"
                              onClick={() => void openAssetDetail(asset)}
                            >
                              {asset.title}
                            </button>
                            <button
                              type="button"
                              className={`vf-icon-btn ${isFav ? 'is-active' : ''}`}
                              onClick={() => void toggleFavorite(asset)}
                              aria-label={isFav ? 'Remove from favorites' : 'Save to favorites'}
                              title={isFav ? 'Saved to favorites' : 'Save to favorites'}
                            >
                              <AppIcon name="chrome.star" size={14} />
                            </button>
                          </div>

                          <div className="vf-card-meta-line">
                            <span>{asset.provider_id}</span>
                            <span>·</span>
                            <span>{formatAssetTypeLabel(asset.asset_type)}</span>
                            <span>·</span>
                            <span className={`vf-lic-text is-${lic.tone}`}>{asset.license_id}</span>
                          </div>

                          <div className="vf-card-actions">
                            <button
                              type="button"
                              className="vf-secondary-btn"
                              onClick={() => void openAssetDetail(asset)}
                            >
                              Preview
                            </button>
                            <button
                              type="button"
                              className={isAttached ? 'vf-attached-btn' : 'vf-primary-btn'}
                              disabled={attaching}
                              onClick={() => void attachAsset(asset)}
                              data-testid={`attach-${asset.asset_id}`}
                            >
                              {isAttached ? 'Attached to Eren' : 'Attach to Eren'}
                            </button>
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>

                <div className="vf-pagination">
                  <button
                    type="button"
                    className="vf-secondary-btn"
                    disabled={page <= 1}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                  >
                    <AppIcon name="chrome.chevronLeft" size={14} /> Previous
                  </button>
                  <span className="vf-page-num">Page {page}</span>
                  <button
                    type="button"
                    className="vf-secondary-btn"
                    disabled={assets.length < 18}
                    onClick={() => setPage((p) => p + 1)}
                  >
                    Next <AppIcon name="chrome.chevronRight" size={14} />
                  </button>
                </div>
              </>
            )}
          </section>
        )}

        {tab === 'favorites' && (
          <section className="vf-workspace-section">
            <div className="vf-section-head">
              <div>
                <h2>Account Favorites</h2>
                <p>Visual assets starred across your Cosmic account.</p>
              </div>
            </div>
            {favorites.length === 0 ? (
              <div className="vf-state-panel is-empty">
                <AppIcon name="chrome.star" size={18} />
                <div>
                  <strong>No favorites saved yet</strong>
                  <p>Star any asset in the catalog to bookmark it for quick reuse across projects.</p>
                </div>
              </div>
            ) : (
              <div className="vf-grid">
                {favorites.map((asset) => (
                  <article key={asset.asset_id} className="vf-card">
                    <button
                      type="button"
                      className="vf-card-preview"
                      onClick={() => void openAssetDetail(asset)}
                    >
                      <AssetSpecimen asset={asset} isLight={isLightTheme} />
                    </button>
                    <div className="vf-card-body">
                      <div className="vf-card-title-row">
                        <button
                          type="button"
                          className="vf-card-title"
                          onClick={() => void openAssetDetail(asset)}
                        >
                          {asset.title}
                        </button>
                        <button
                          type="button"
                          className="vf-icon-btn is-active"
                          onClick={() => void toggleFavorite(asset)}
                          aria-label="Remove favorite"
                        >
                          <AppIcon name="chrome.trash" size={13} />
                        </button>
                      </div>
                      <div className="vf-card-meta-line">
                        <span>{asset.provider_id}</span>
                        <span>·</span>
                        <span>{asset.license_id}</span>
                      </div>
                      <div className="vf-card-actions">
                        <button
                          type="button"
                          className="vf-primary-btn"
                          onClick={() => void attachAsset(asset)}
                        >
                          Attach to Eren
                        </button>
                      </div>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </section>
        )}

        {tab === 'collections' && (
          <section className="vf-workspace-section">
            <div className="vf-split-columns">
              <div className="vf-panel-card">
                <h2>Create User Collection</h2>
                <form className="vf-form" onSubmit={handleCreateCollection}>
                  <label>
                    <span>Collection Name</span>
                    <input
                      value={newCollectionName}
                      onChange={(e) => setNewCollectionName(e.target.value)}
                      placeholder="e.g. Fintech Dark UI Kit"
                      required
                    />
                  </label>
                  <label>
                    <span>Description</span>
                    <input
                      value={newCollectionDesc}
                      onChange={(e) => setNewCollectionDesc(e.target.value)}
                      placeholder="Short visual system note"
                    />
                  </label>
                  <button
                    type="submit"
                    className="vf-primary-btn"
                    disabled={creatingCollection || !newCollectionName.trim()}
                  >
                    <AppIcon name="chrome.plus" size={14} /> Create Collection
                  </button>
                </form>

                <h3 className="vf-subhead">Your Collections</h3>
                {userCollections.length === 0 ? (
                  <p className="vf-muted-copy">No custom collections yet.</p>
                ) : (
                  <div className="vf-collection-list">
                    {userCollections.map((col) => (
                      <div key={col.id} className="vf-collection-row">
                        <div className="vf-collection-info">
                          <strong>{col.name}</strong>
                          <small>
                            {col.items.length} assets{col.description ? ` · ${col.description}` : ''}
                          </small>
                        </div>
                        <button
                          type="button"
                          className="vf-icon-btn"
                          onClick={() => void handleDeleteCollection(col.id)}
                          aria-label={`Delete ${col.name}`}
                        >
                          <AppIcon name="chrome.trash" size={14} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="vf-panel-card">
                <h2>Curated First-Party Packs</h2>
                <div className="vf-collection-list">
                  {curatedCollections.map((col) => (
                    <div key={col.id} className="vf-curated-pack">
                      <div className="vf-collection-info">
                        <strong>{col.name}</strong>
                        <small>{col.description}</small>
                      </div>
                      <div className="vf-curated-items">
                        {col.items.map((item) => (
                          <button
                            key={item.asset_id}
                            type="button"
                            className="vf-mini-asset-btn"
                            onClick={() => void openAssetDetail(item)}
                          >
                            <span>{item.title}</span>
                            <small>{item.format}</small>
                          </button>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </section>
        )}

        {tab === 'workspace' && (
          <section className="vf-workspace-section">
            <div className="vf-split-columns">
              <div className="vf-panel-card">
                <h2>Project Design DNA Brief</h2>
                <p className="vf-muted-copy">
                  Automatically shared with Eren so generated code follows your visual direction.
                </p>
                <form className="vf-form" onSubmit={handleSaveDesignBrief}>
                  <div className="vf-form-grid">
                    <label>
                      <span>Visual Style</span>
                      <input
                        value={designBrief.visual_style}
                        onChange={(e) =>
                          setDesignBrief({ ...designBrief, visual_style: e.target.value })
                        }
                        placeholder="e.g. Editorial Brutalist / Obsidian Glass"
                      />
                    </label>
                    <label>
                      <span>Brand Personality</span>
                      <input
                        value={designBrief.brand_personality}
                        onChange={(e) =>
                          setDesignBrief({ ...designBrief, brand_personality: e.target.value })
                        }
                        placeholder="e.g. Crisp, architectural, high-trust"
                      />
                    </label>
                  </div>
                  <label>
                    <span>Color Palette (comma separated hex / names)</span>
                    <input
                      value={paletteInput}
                      onChange={(e) => setPaletteInput(e.target.value)}
                      placeholder="#09090b, #f4f4f5, #7fc193"
                    />
                  </label>
                  <div className="vf-form-grid">
                    <label>
                      <span>Typography Direction</span>
                      <input
                        value={designBrief.typography_direction}
                        onChange={(e) =>
                          setDesignBrief({
                            ...designBrief,
                            typography_direction: e.target.value,
                          })
                        }
                        placeholder="e.g. Inter + JetBrains Mono"
                      />
                    </label>
                    <label>
                      <span>Icon Style</span>
                      <input
                        value={designBrief.icon_style}
                        onChange={(e) =>
                          setDesignBrief({ ...designBrief, icon_style: e.target.value })
                        }
                        placeholder="e.g. Lucide 1.5px stroke monochrome"
                      />
                    </label>
                  </div>
                  <div className="vf-form-grid">
                    <label>
                      <span>Motion Preference</span>
                      <select
                        value={designBrief.motion_preference}
                        onChange={(e) =>
                          setDesignBrief({ ...designBrief, motion_preference: e.target.value })
                        }
                      >
                        <option value="subtle">Subtle (prefers-reduced-motion)</option>
                        <option value="expressive">Expressive</option>
                        <option value="minimal">Minimal / Static</option>
                      </select>
                    </label>
                    <label>
                      <span>Layout Density</span>
                      <select
                        value={designBrief.layout_density}
                        onChange={(e) =>
                          setDesignBrief({ ...designBrief, layout_density: e.target.value })
                        }
                      >
                        <option value="balanced">Balanced</option>
                        <option value="editorial">Editorial (Generous)</option>
                        <option value="compact">Compact Workbench</option>
                      </select>
                    </label>
                  </div>
                  <label>
                    <span>Notes for Eren</span>
                    <textarea
                      rows={3}
                      value={designBrief.notes}
                      onChange={(e) =>
                        setDesignBrief({ ...designBrief, notes: e.target.value })
                      }
                      placeholder="Specific aesthetic rules, contrast goals, or grid constraints…"
                    />
                  </label>
                  <button
                    type="submit"
                    className="vf-primary-btn"
                    disabled={savingBrief}
                    data-testid="button-save-design-brief"
                  >
                    {savingBrief ? 'Saving…' : 'Save Design Brief'}
                  </button>
                </form>
              </div>

              <div className="vf-panel-stack">
                <div className="vf-panel-card">
                  <h2>Attached to Eren ({attachments.length})</h2>
                  <p className="vf-muted-copy">
                    Attaching assets prepares Eren&apos;s context without modifying workspace files.
                  </p>
                  {attachments.length === 0 ? (
                    <p className="vf-muted-copy">No visual assets attached to this project yet.</p>
                  ) : (
                    <div className="vf-attachment-list">
                      {attachments.map((att) => (
                        <div key={att.id} className="vf-attachment-row">
                          <div className="vf-attachment-thumb">
                            <AssetSpecimen asset={att.asset} isLight={isLightTheme} />
                          </div>
                          <div className="vf-attachment-info">
                            <strong>{att.asset.title}</strong>
                            <small>
                              {att.intended_role || att.asset.asset_type} · {att.asset.license_id}
                            </small>
                          </div>
                          <button
                            type="button"
                            className="vf-icon-btn"
                            onClick={() => void detachAttachment(att.id)}
                            aria-label={`Detach ${att.asset.title}`}
                          >
                            <AppIcon name="chrome.close" size={14} />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="vf-panel-card">
                  <h2>Upload Private Project Asset</h2>
                  <p className="vf-muted-copy">
                    Supports SVG (sanitized), Lottie JSON (&le;512KB), PNG, JPG, and WEBP. Isolated to your user and project.
                  </p>
                  <form className="vf-form" onSubmit={handleUploadSubmit}>
                    <label>
                      <span>Select File</span>
                      <input
                        type="file"
                        accept=".svg,.json,.png,.jpg,.jpeg,.webp"
                        onChange={handleFileChange}
                        required
                      />
                    </label>
                    <div className="vf-form-grid">
                      <label>
                        <span>Title</span>
                        <input
                          value={uploadTitle}
                          onChange={(e) => setUploadTitle(e.target.value)}
                          placeholder="Brand Logo"
                        />
                      </label>
                      <label>
                        <span>License ID</span>
                        <input
                          value={uploadLicense}
                          onChange={(e) => setUploadLicense(e.target.value)}
                          placeholder="Proprietary / MIT"
                        />
                      </label>
                    </div>
                    <button type="submit" className="vf-primary-btn" disabled={uploading}>
                      <AppIcon name="chrome.upload" size={14} />{' '}
                      {uploading ? 'Verifying & Uploading…' : 'Upload Private Asset'}
                    </button>
                  </form>
                </div>
              </div>
            </div>

            {designDna && (
              <div className="vf-dna-grid" data-testid="section-design-dna">
                <div className="vf-panel-card">
                  <div className="vf-dna-header">
                    <div>
                      <h2>Project Design DNA</h2>
                      <p className="vf-muted-copy">
                        Precedence: <strong>{designDna.source_precedence}</strong> (user &gt; existing_project &gt; eren_generated)
                        {' · '}
                        {lockedFields.length} locked field(s)
                      </p>
                    </div>
                  </div>
                  <form className="vf-form" onSubmit={handleSaveDesignDna}>
                    <div className="vf-form-grid">
                      <label>
                        <span className="vf-dna-label-row">
                          <span>Visual Mood</span>
                          <button
                            type="button"
                            className={`vf-dna-lock-btn ${lockedFields.includes('visual_identity.visual_mood') ? 'is-locked' : ''}`}
                            onClick={() => toggleLockField('visual_identity.visual_mood')}
                          >
                            {lockedFields.includes('visual_identity.visual_mood') ? 'Locked' : 'Lock'}
                          </button>
                        </span>
                        <input
                          value={designDna.visual_identity.visual_mood}
                          onChange={(e) =>
                            setDesignDna({
                              ...designDna,
                              visual_identity: { ...designDna.visual_identity, visual_mood: e.target.value },
                            })
                          }
                          placeholder="e.g. Quiet architectural precision"
                        />
                      </label>
                      <label>
                        <span>Reference Websites (comma separated)</span>
                        <input
                          value={referenceWebsitesInput}
                          onChange={(e) => setReferenceWebsitesInput(e.target.value)}
                          placeholder="https://linear.app, https://stripe.com"
                        />
                      </label>
                    </div>

                    <div className="vf-form-grid">
                      <label>
                        <span className="vf-dna-label-row">
                          <span>Primary Color</span>
                          <button
                            type="button"
                            className={`vf-dna-lock-btn ${lockedFields.includes('color_system.primary') ? 'is-locked' : ''}`}
                            onClick={() => toggleLockField('color_system.primary')}
                          >
                            {lockedFields.includes('color_system.primary') ? 'Locked' : 'Lock'}
                          </button>
                        </span>
                        <input
                          value={designDna.color_system.primary}
                          onChange={(e) =>
                            setDesignDna({
                              ...designDna,
                              color_system: { ...designDna.color_system, primary: e.target.value },
                            })
                          }
                        />
                      </label>
                      <label>
                        <span className="vf-dna-label-row">
                          <span>Accent Color</span>
                          <button
                            type="button"
                            className={`vf-dna-lock-btn ${lockedFields.includes('color_system.accent') ? 'is-locked' : ''}`}
                            onClick={() => toggleLockField('color_system.accent')}
                          >
                            {lockedFields.includes('color_system.accent') ? 'Locked' : 'Lock'}
                          </button>
                        </span>
                        <input
                          value={designDna.color_system.accent}
                          onChange={(e) =>
                            setDesignDna({
                              ...designDna,
                              color_system: { ...designDna.color_system, accent: e.target.value },
                            })
                          }
                        />
                      </label>
                    </div>

                    <div className="vf-form-grid">
                      <label>
                        <span className="vf-dna-label-row">
                          <span>Heading Font</span>
                          <button
                            type="button"
                            className={`vf-dna-lock-btn ${lockedFields.includes('typography.heading_font') ? 'is-locked' : ''}`}
                            onClick={() => toggleLockField('typography.heading_font')}
                          >
                            {lockedFields.includes('typography.heading_font') ? 'Locked' : 'Lock'}
                          </button>
                        </span>
                        <input
                          value={designDna.typography.heading_font}
                          onChange={(e) =>
                            setDesignDna({
                              ...designDna,
                              typography: { ...designDna.typography, heading_font: e.target.value },
                            })
                          }
                        />
                      </label>
                      <label>
                        <span className="vf-dna-label-row">
                          <span>Body Font</span>
                          <button
                            type="button"
                            className={`vf-dna-lock-btn ${lockedFields.includes('typography.body_font') ? 'is-locked' : ''}`}
                            onClick={() => toggleLockField('typography.body_font')}
                          >
                            {lockedFields.includes('typography.body_font') ? 'Locked' : 'Lock'}
                          </button>
                        </span>
                        <input
                          value={designDna.typography.body_font}
                          onChange={(e) =>
                            setDesignDna({
                              ...designDna,
                              typography: { ...designDna.typography, body_font: e.target.value },
                            })
                          }
                        />
                      </label>
                    </div>

                    <div className="vf-form-grid">
                      <label>
                        <span>Spacing &amp; Container</span>
                        <input
                          value={`${designDna.geometry.spacing_scale} · ${designDna.geometry.container_width}`}
                          onChange={(e) =>
                            setDesignDna({
                              ...designDna,
                              geometry: { ...designDna.geometry, spacing_scale: e.target.value },
                            })
                          }
                        />
                      </label>
                      <label>
                        <span>Motion Timing</span>
                        <input
                          value={designDna.motion_language.duration_base}
                          onChange={(e) =>
                            setDesignDna({
                              ...designDna,
                              motion_language: { ...designDna.motion_language, duration_base: e.target.value },
                            })
                          }
                        />
                      </label>
                    </div>

                    <button
                      type="submit"
                      className="vf-primary-btn"
                      disabled={savingDna}
                      data-testid="button-save-design-dna"
                    >
                      {savingDna ? 'Saving Design DNA…' : 'Save Design DNA & Locks'}
                    </button>
                  </form>
                </div>

                <div className="vf-panel-card">
                  <h2>Detected Workspace Design System</h2>
                  <p className="vf-muted-copy">
                    Scanned from workspace files so Eren extends existing tokens instead of replacing them.
                  </p>
                  {designDna.existing_design_system ? (
                    <dl className="vf-detail-specs vf-dna-specs">
                      <div>
                        <dt>Framework</dt>
                        <dd>{designDna.existing_design_system.framework}</dd>
                      </div>
                      <div>
                        <dt>Tailwind / shadcn</dt>
                        <dd>
                          {designDna.existing_design_system.has_tailwind ? 'Tailwind' : 'No Tailwind'}
                          {' · '}
                          {designDna.existing_design_system.has_shadcn ? 'shadcn detected' : 'Custom primitives'}
                        </dd>
                      </div>
                      <div>
                        <dt>Detected Fonts</dt>
                        <dd>
                          {designDna.existing_design_system.detected_fonts.length > 0
                            ? designDna.existing_design_system.detected_fonts.join(', ')
                            : 'System default'}
                        </dd>
                      </div>
                      <div>
                        <dt>CSS / Token Files</dt>
                        <dd>
                          {designDna.existing_design_system.css_files.length > 0
                            ? designDna.existing_design_system.css_files.slice(0, 4).join(', ')
                            : 'None yet'}
                        </dd>
                      </div>
                    </dl>
                  ) : (
                    <p className="vf-muted-copy">No workspace scan metadata recorded yet.</p>
                  )}
                </div>
              </div>
            )}

            <div className="vf-panel-card vf-provenance-card">
              <h2>Integrated Asset Provenance &amp; Licensing Ledger</h2>
              {provenance.length === 0 ? (
                <p className="vf-muted-copy">
                  No Visual Foundry assets have been installed into workspace files yet.
                </p>
              ) : (
                <div className="vf-table-wrap">
                  <table className="vf-table">
                    <thead>
                      <tr>
                        <th>Asset</th>
                        <th>Provider</th>
                        <th>License</th>
                        <th>Installed Paths</th>
                        <th>Installed At</th>
                      </tr>
                    </thead>
                    <tbody>
                      {provenance.map((rec) => (
                        <tr key={rec.id}>
                          <td>
                            <strong>{rec.title}</strong>
                            <small>{rec.asset_id}</small>
                          </td>
                          <td>{rec.provider_id}</td>
                          <td>
                            {rec.license_id}
                            {rec.attribution_required ? ' (Notice)' : ''}
                          </td>
                          <td>
                            <code>{rec.installed_paths.join(', ')}</code>
                          </td>
                          <td>{new Date(rec.installed_at).toLocaleString()}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </section>
        )}
      </main>

      {selectedAsset && (
        <div
          className="vf-drawer-backdrop"
          role="presentation"
          onMouseDown={(e) => {
            if (e.currentTarget === e.target) setSelectedAsset(null);
          }}
        >
          <aside
            className="vf-drawer"
            role="dialog"
            aria-modal="true"
            aria-label={selectedAsset.title}
            data-testid="vf-detail-drawer"
          >
            <div className="vf-drawer-head">
              <div>
                <span className="vf-kicker">
                  {selectedAsset.provider_id} · {formatAssetTypeLabel(selectedAsset.asset_type)}
                </span>
                <h2>{selectedAsset.title}</h2>
              </div>
              <button
                type="button"
                className="vf-icon-btn"
                onClick={() => setSelectedAsset(null)}
                aria-label="Close asset detail"
              >
                <AppIcon name="chrome.close" size={16} />
              </button>
            </div>

            <div className="vf-drawer-preview">
              <AssetSpecimen
                asset={assetDetail?.asset ?? selectedAsset}
                isLight={isLightTheme}
                lottieData={detailLottie}
                large
              />
            </div>

            {loadingDetail ? (
              <div className="vf-drawer-loading">
                <AnimatedIcon name="states.running" state="running" mode="loop" size={16} />
                <span>Inspecting license, download metadata, and dependencies…</span>
              </div>
            ) : (
              <div className="vf-drawer-body">
                {(() => {
                  const detailAsset = assetDetail?.asset ?? selectedAsset;
                  const licEval = assetDetail?.license_evaluation;
                  const blocked = licEval ? !licEval.permitted : getLicenseSummary(detailAsset).tone === 'blocked';
                  const warn = licEval ? licEval.requires_attribution : Boolean(detailAsset.attribution_required);
                  return (
                    <div
                      className={`vf-license-box ${blocked ? 'is-blocked' : warn ? 'is-warn' : 'is-ok'}`}
                    >
                      <AppIcon
                        name={blocked ? 'states.error' : warn ? 'states.warning' : 'chrome.shield'}
                        size={15}
                      />
                      <div>
                        <strong>
                          License: {detailAsset.license_id} ·{' '}
                          {blocked
                            ? 'Install Blocked'
                            : detailAsset.commercial_use
                              ? 'Commercial Allowed'
                              : 'Restricted'}
                        </strong>
                        <p>
                          {licEval?.reason ||
                            licEval?.warning ||
                            (detailAsset.attribution_required
                              ? `Attribution required for ${detailAsset.creator} — THIRD_PARTY_NOTICES.md will be updated automatically upon install.`
                              : `Verified commercial-safe asset by ${detailAsset.creator}.`)}
                        </p>
                      </div>
                    </div>
                  );
                })()}

                <p className="vf-drawer-desc">
                  {(assetDetail?.asset ?? selectedAsset).description}
                </p>

                <dl className="vf-detail-specs">
                  <div>
                    <dt>Creator</dt>
                    <dd>{(assetDetail?.asset ?? selectedAsset).creator}</dd>
                  </div>
                  <div>
                    <dt>Format</dt>
                    <dd>{(assetDetail?.asset ?? selectedAsset).format.toUpperCase()}</dd>
                  </div>
                  <div>
                    <dt>Frameworks</dt>
                    <dd>
                      {(assetDetail?.asset ?? selectedAsset).framework_compatibility.join(', ') ||
                        'Framework-agnostic'}
                    </dd>
                  </div>
                  <div>
                    <dt>Source</dt>
                    <dd>
                      <a
                        href={(assetDetail?.asset ?? selectedAsset).source_url}
                        target="_blank"
                        rel="noreferrer"
                      >
                        Upstream Origin <AppIcon name="chrome.external" size={11} />
                      </a>
                    </dd>
                  </div>
                </dl>

                {assetDetail?.download_reference && (
                  <div className="vf-files-preview">
                    <strong>Planned File Targets &amp; Dependencies</strong>
                    <ul>
                      {assetDetail.download_reference.files.map((f) => (
                        <li key={f.suggested_path}>
                          <code>{f.suggested_path}</code>
                        </li>
                      ))}
                    </ul>
                    {assetDetail.download_reference.dependencies.length > 0 && (
                      <p className="vf-deps-line">
                        Dependencies:{' '}
                        {assetDetail.download_reference.dependencies
                          .map((d) => `${d.name}@${d.version}`)
                          .join(', ')}
                      </p>
                    )}
                    {assetDetail.download_reference.env_vars &&
                      assetDetail.download_reference.env_vars.length > 0 && (
                        <p className="vf-deps-line">
                          Env vars required: {assetDetail.download_reference.env_vars.join(', ')}
                        </p>
                      )}
                    {assetDetail.download_reference.usage_snippet && (
                      <pre className="vf-snippet-code">
                        <code>{assetDetail.download_reference.usage_snippet}</code>
                      </pre>
                    )}
                  </div>
                )}

                <div className="vf-attach-form">
                  <label>
                    <span>Intended Role (optional)</span>
                    <input
                      value={attachRole}
                      onChange={(e) => setAttachRole(e.target.value)}
                      placeholder="e.g. Hero section / Primary font"
                    />
                  </label>
                  <label>
                    <span>Usage Note for Eren (optional)</span>
                    <input
                      value={attachUsage}
                      onChange={(e) => setAttachUsage(e.target.value)}
                      placeholder="e.g. Use on the landing page hero"
                    />
                  </label>
                </div>

                <div className="vf-drawer-actions">
                  <button
                    type="button"
                    className="vf-primary-btn"
                    disabled={attaching}
                    onClick={() =>
                      void attachAsset(assetDetail?.asset ?? selectedAsset, { launchEren: true })
                    }
                    data-testid="button-vf-use-in-project"
                  >
                    <AppIcon name="modes.eren" size={14} /> Use in Project (Open Eren)
                  </button>
                  <button
                    type="button"
                    className="vf-secondary-btn"
                    disabled={attaching}
                    onClick={() => void attachAsset(assetDetail?.asset ?? selectedAsset)}
                    data-testid="button-vf-attach-detail"
                  >
                    <AppIcon name="chrome.attach" size={14} /> Attach Only
                  </button>
                  <button
                    type="button"
                    className="vf-secondary-btn"
                    disabled={planningPreview}
                    onClick={() => void previewInstallPlan(assetDetail?.asset ?? selectedAsset)}
                  >
                    {planningPreview ? 'Planning…' : 'Preview Install Plan'}
                  </button>
                  <button
                    type="button"
                    className="vf-secondary-btn"
                    onClick={() => void toggleFavorite(assetDetail?.asset ?? selectedAsset)}
                  >
                    <AppIcon name="chrome.star" size={14} />{' '}
                    {favoriteIds.has(selectedAsset.asset_id) ? 'Favorited' : 'Favorite'}
                  </button>
                </div>

                {userCollections.length > 0 && (
                  <div className="vf-collection-picker">
                    <select
                      value={selectedCollectionId}
                      onChange={(e) => setSelectedCollectionId(e.target.value)}
                      aria-label="Choose collection"
                    >
                      {userCollections.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="vf-secondary-btn"
                      onClick={() =>
                        void addAssetToSelectedCollection(assetDetail?.asset ?? selectedAsset)
                      }
                    >
                      Add to Collection
                    </button>
                  </div>
                )}

                {planPreview && (
                  <div className="vf-plan-preview" data-testid="vf-plan-preview">
                    <strong>
                      Dry-Run Plan ({planPreview.can_apply ? 'Ready' : 'Blocked'}) · Stack:{' '}
                      {planPreview.detected_stack.framework}
                    </strong>
                    {planPreview.block_reasons.length > 0 && (
                      <p className="vf-plan-block">{planPreview.block_reasons.join('; ')}</p>
                    )}
                    <ul>
                      {planPreview.target_files.map((tf) => (
                        <li key={tf.target_path}>
                          <code>{tf.target_path}</code> · {tf.conflict ? 'Conflict (exists)' : 'New file'} · {tf.byte_size} B
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}
