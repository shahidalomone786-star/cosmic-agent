import { promises as fs } from "node:fs";
import path from "node:path";
import {
  listWorkspace,
  readWorkspaceFile,
  workspacePath,
} from "../workspace/local-workspace";
import type { ProjectAttachment, ProjectDesignBrief } from "./types";

export type DesignDnaPrecedence = "user" | "existing_project" | "eren_generated";

export interface DesignDnaVisualIdentity {
  design_style: string;
  brand_personality: string;
  visual_mood: string;
  target_audience: string;
  reference_websites: string[];
  attached_visual_references: string[];
}

export interface DesignDnaColorSystem {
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
}

export interface DesignDnaTypography {
  display_font: string;
  heading_font: string;
  body_font: string;
  mono_font: string;
  font_weights: number[];
  type_scale: string;
  line_heights: {
    heading: string;
    body: string;
  };
  letter_spacing: {
    heading: string;
    body: string;
  };
}

export interface DesignDnaGeometry {
  spacing_scale: string;
  border_radius: {
    sm: string;
    md: string;
    lg: string;
  };
  container_width: string;
  grid_system: string;
  component_proportions: string;
  shadows: {
    subtle: string;
    elevated: string;
  };
}

export interface DesignDnaVisualAssets {
  icon_family: string;
  illustration_style: string;
  animation_style: string;
  attached_asset_ids: string[];
  backgrounds_and_textures: string[];
}

export interface DesignDnaMotionLanguage {
  duration_fast: string;
  duration_base: string;
  easing: string;
  hover_behavior: string;
  scroll_interactions: string;
  page_transitions: string;
  loading_states: string;
  reduced_motion_supported: boolean;
}

export interface ExistingWorkspaceDesignSystem {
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

export interface ProjectDesignDna {
  version: 1;
  user_id: string;
  project_id: string;
  source_precedence: DesignDnaPrecedence;
  user_locked_fields: string[];
  visual_identity: DesignDnaVisualIdentity;
  color_system: DesignDnaColorSystem;
  typography: DesignDnaTypography;
  geometry: DesignDnaGeometry;
  visual_assets: DesignDnaVisualAssets;
  motion_language: DesignDnaMotionLanguage;
  existing_design_system: ExistingWorkspaceDesignSystem | null;
  notes: string;
  updated_at: string;
}

export interface MergeDesignDnaResult {
  dna: ProjectDesignDna;
  applied_fields: string[];
  preserved_locked_fields: string[];
  warnings: string[];
}

const DEFAULT_DESIGN_DNA_TEMPLATE = {
  visual_identity: {
    design_style: "",
    brand_personality: "",
    visual_mood: "",
    target_audience: "",
    reference_websites: [] as string[],
    attached_visual_references: [] as string[],
  },
  color_system: {
    primary: "#e4e4e7",
    secondary: "#a1a1aa",
    accent: "#7fc193",
    background: "#09090b",
    surface: "#111114",
    text: "#fafafa",
    muted_text: "#a1a1aa",
    border: "#27272a",
    semantic: {
      success: "#7fc193",
      warning: "#d4b36a",
      error: "#e5a0a0",
      info: "#93c5fd",
    },
    gradients: [] as string[],
  },
  typography: {
    display_font: "Inter, system-ui, sans-serif",
    heading_font: "Inter, system-ui, sans-serif",
    body_font: "Inter, system-ui, sans-serif",
    mono_font: "JetBrains Mono, ui-monospace, monospace",
    font_weights: [400, 500, 600, 700],
    type_scale: "Major Third (1.25)",
    line_heights: {
      heading: "1.18",
      body: "1.6",
    },
    letter_spacing: {
      heading: "-0.02em",
      body: "0em",
    },
  },
  geometry: {
    spacing_scale: "4px base (4, 8, 12, 16, 24, 32, 48, 64)",
    border_radius: {
      sm: "6px",
      md: "10px",
      lg: "14px",
    },
    container_width: "1200px",
    grid_system: "12-column responsive CSS grid / flexbox",
    component_proportions: "balanced (1.5x touch-safe spacing)",
    shadows: {
      subtle: "0 1px 2px rgba(0, 0, 0, 0.25)",
      elevated: "0 14px 36px rgba(0, 0, 0, 0.45)",
    },
  },
  visual_assets: {
    icon_family: "Lucide 1.5px stroke",
    illustration_style: "Crisp architectural vector",
    animation_style: "Subtle compositor transform & opacity",
    attached_asset_ids: [] as string[],
    backgrounds_and_textures: [] as string[],
  },
  motion_language: {
    duration_fast: "150ms",
    duration_base: "220ms",
    easing: "cubic-bezier(0.22, 1, 0.36, 1)",
    hover_behavior: "Subtle luminance & 1px translate lift",
    scroll_interactions: "Restrained reveal on intersect",
    page_transitions: "180ms opacity crossfade",
    loading_states: "Skeleton shimmer & disabled submit guard",
    reduced_motion_supported: true,
  },
};

function sanitizeString(value: unknown, maxLen = 240): string {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLen);
}

function sanitizeStringArray(value: unknown, maxItems = 16, maxLen = 160): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.trim()) {
      out.push(item.trim().slice(0, maxLen));
    }
    if (out.length >= maxItems) break;
  }
  return Array.from(new Set(out));
}

function sanitizeNumberArray(value: unknown, maxItems = 10): number[] {
  if (!Array.isArray(value)) return [];
  const out: number[] = [];
  for (const item of value) {
    const n = typeof item === "number" ? item : Number(item);
    if (Number.isFinite(n) && n >= 100 && n <= 950) {
      out.push(Math.round(n));
    }
    if (out.length >= maxItems) break;
  }
  return Array.from(new Set(out));
}

export function createEmptyProjectDesignDna(
  userId: string,
  projectId: string,
): ProjectDesignDna {
  return {
    version: 1,
    user_id: userId,
    project_id: projectId,
    source_precedence: "eren_generated",
    user_locked_fields: [],
    visual_identity: structuredClone(DEFAULT_DESIGN_DNA_TEMPLATE.visual_identity),
    color_system: structuredClone(DEFAULT_DESIGN_DNA_TEMPLATE.color_system),
    typography: structuredClone(DEFAULT_DESIGN_DNA_TEMPLATE.typography),
    geometry: structuredClone(DEFAULT_DESIGN_DNA_TEMPLATE.geometry),
    visual_assets: structuredClone(DEFAULT_DESIGN_DNA_TEMPLATE.visual_assets),
    motion_language: structuredClone(DEFAULT_DESIGN_DNA_TEMPLATE.motion_language),
    existing_design_system: null,
    notes: "",
    updated_at: new Date().toISOString(),
  };
}

export function normalizeStoredDesignDna(
  raw: unknown,
  fallbackUserId: string,
  fallbackProjectId: string,
): ProjectDesignDna | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const base = createEmptyProjectDesignDna(fallbackUserId, fallbackProjectId);

  if (
    obj.source_precedence === "user" ||
    obj.source_precedence === "existing_project" ||
    obj.source_precedence === "eren_generated"
  ) {
    base.source_precedence = obj.source_precedence;
  }
  base.user_locked_fields = sanitizeStringArray(obj.user_locked_fields, 40, 80);
  if (typeof obj.notes === "string") {
    base.notes = obj.notes.trim().slice(0, 1200);
  }
  if (typeof obj.updated_at === "string" && obj.updated_at.trim()) {
    base.updated_at = obj.updated_at.trim();
  }

  if (obj.visual_identity && typeof obj.visual_identity === "object") {
    const vi = obj.visual_identity as Record<string, unknown>;
    base.visual_identity.design_style =
      sanitizeString(vi.design_style) || base.visual_identity.design_style;
    base.visual_identity.brand_personality =
      sanitizeString(vi.brand_personality) || base.visual_identity.brand_personality;
    base.visual_identity.visual_mood =
      sanitizeString(vi.visual_mood) || base.visual_identity.visual_mood;
    base.visual_identity.target_audience =
      sanitizeString(vi.target_audience) || base.visual_identity.target_audience;
    const refs = sanitizeStringArray(vi.reference_websites);
    if (refs.length > 0) base.visual_identity.reference_websites = refs;
    const visualRefs = sanitizeStringArray(vi.attached_visual_references);
    if (visualRefs.length > 0) base.visual_identity.attached_visual_references = visualRefs;
  }

  if (obj.color_system && typeof obj.color_system === "object") {
    const cs = obj.color_system as Record<string, unknown>;
    for (const key of [
      "primary",
      "secondary",
      "accent",
      "background",
      "surface",
      "text",
      "muted_text",
      "border",
    ] as const) {
      const val = sanitizeString(cs[key], 120);
      if (val) base.color_system[key] = val;
    }
    if (cs.semantic && typeof cs.semantic === "object") {
      const sem = cs.semantic as Record<string, unknown>;
      for (const sk of ["success", "warning", "error", "info"] as const) {
        const val = sanitizeString(sem[sk], 120);
        if (val) base.color_system.semantic[sk] = val;
      }
    }
    const grads = sanitizeStringArray(cs.gradients, 8, 220);
    if (grads.length > 0) base.color_system.gradients = grads;
  }

  if (obj.typography && typeof obj.typography === "object") {
    const ty = obj.typography as Record<string, unknown>;
    for (const key of ["display_font", "heading_font", "body_font", "mono_font", "type_scale"] as const) {
      const val = sanitizeString(ty[key], 160);
      if (val) base.typography[key] = val;
    }
    const weights = sanitizeNumberArray(ty.font_weights);
    if (weights.length > 0) base.typography.font_weights = weights;
    if (ty.line_heights && typeof ty.line_heights === "object") {
      const lh = ty.line_heights as Record<string, unknown>;
      if (sanitizeString(lh.heading, 40)) base.typography.line_heights.heading = sanitizeString(lh.heading, 40);
      if (sanitizeString(lh.body, 40)) base.typography.line_heights.body = sanitizeString(lh.body, 40);
    }
    if (ty.letter_spacing && typeof ty.letter_spacing === "object") {
      const ls = ty.letter_spacing as Record<string, unknown>;
      if (sanitizeString(ls.heading, 40)) base.typography.letter_spacing.heading = sanitizeString(ls.heading, 40);
      if (sanitizeString(ls.body, 40)) base.typography.letter_spacing.body = sanitizeString(ls.body, 40);
    }
  }

  if (obj.geometry && typeof obj.geometry === "object") {
    const gm = obj.geometry as Record<string, unknown>;
    for (const key of [
      "spacing_scale",
      "container_width",
      "grid_system",
      "component_proportions",
    ] as const) {
      const val = sanitizeString(gm[key], 180);
      if (val) base.geometry[key] = val;
    }
    if (gm.border_radius && typeof gm.border_radius === "object") {
      const br = gm.border_radius as Record<string, unknown>;
      for (const rk of ["sm", "md", "lg"] as const) {
        const val = sanitizeString(br[rk], 40);
        if (val) base.geometry.border_radius[rk] = val;
      }
    }
    if (gm.shadows && typeof gm.shadows === "object") {
      const sh = gm.shadows as Record<string, unknown>;
      if (sanitizeString(sh.subtle, 180)) base.geometry.shadows.subtle = sanitizeString(sh.subtle, 180);
      if (sanitizeString(sh.elevated, 180)) base.geometry.shadows.elevated = sanitizeString(sh.elevated, 180);
    }
  }

  if (obj.visual_assets && typeof obj.visual_assets === "object") {
    const va = obj.visual_assets as Record<string, unknown>;
    for (const key of ["icon_family", "illustration_style", "animation_style"] as const) {
      const val = sanitizeString(va[key], 160);
      if (val) base.visual_assets[key] = val;
    }
    const attached = sanitizeStringArray(va.attached_asset_ids, 24, 160);
    if (attached.length > 0) base.visual_assets.attached_asset_ids = attached;
    const bgs = sanitizeStringArray(va.backgrounds_and_textures, 12, 180);
    if (bgs.length > 0) base.visual_assets.backgrounds_and_textures = bgs;
  }

  if (obj.motion_language && typeof obj.motion_language === "object") {
    const ml = obj.motion_language as Record<string, unknown>;
    for (const key of [
      "duration_fast",
      "duration_base",
      "easing",
      "hover_behavior",
      "scroll_interactions",
      "page_transitions",
      "loading_states",
    ] as const) {
      const val = sanitizeString(ml[key], 160);
      if (val) base.motion_language[key] = val;
    }
    if (typeof ml.reduced_motion_supported === "boolean") {
      base.motion_language.reduced_motion_supported = ml.reduced_motion_supported;
    }
  }

  if (obj.existing_design_system && typeof obj.existing_design_system === "object") {
    base.existing_design_system = obj.existing_design_system as ExistingWorkspaceDesignSystem;
  }

  return base;
}

export function hydrateDesignDnaFromBrief(
  brief: ProjectDesignBrief | null,
  attachments: ProjectAttachment[],
  userId: string,
  projectId: string,
  existingWorkspaceSystem?: ExistingWorkspaceDesignSystem | null,
): ProjectDesignDna {
  const dna =
    (brief?.design_dna ? normalizeStoredDesignDna(brief.design_dna, userId, projectId) : null) ??
    createEmptyProjectDesignDna(userId, projectId);

  if (brief) {
    const briefHasUserValues = Boolean(
      brief.visual_style ||
        brief.brand_personality ||
        brief.color_palette.length > 0 ||
        brief.typography_direction ||
        brief.icon_style ||
        brief.notes,
    );
    if (briefHasUserValues && !brief.design_dna) {
      dna.source_precedence = "user";
    }
    if (brief.visual_style && !dna.visual_identity.design_style) {
      dna.visual_identity.design_style = brief.visual_style;
    }
    if (brief.brand_personality && !dna.visual_identity.brand_personality) {
      dna.visual_identity.brand_personality = brief.brand_personality;
    }
    if (brief.color_palette.length > 0 && !brief.design_dna) {
      dna.color_system.primary = brief.color_palette[0] ?? dna.color_system.primary;
      if (brief.color_palette[1]) dna.color_system.secondary = brief.color_palette[1];
      if (brief.color_palette[2]) dna.color_system.accent = brief.color_palette[2];
      if (brief.color_palette[3]) dna.color_system.background = brief.color_palette[3];
    }
    if (brief.typography_direction && !brief.design_dna) {
      dna.typography.heading_font = brief.typography_direction;
      dna.typography.body_font = brief.typography_direction;
    }
    if (brief.icon_style && !brief.design_dna) {
      dna.visual_assets.icon_family = brief.icon_style;
    }
    if (brief.motion_preference && !brief.design_dna) {
      dna.motion_language.scroll_interactions = brief.motion_preference;
      dna.visual_assets.animation_style = brief.motion_preference;
    }
    if (brief.layout_density && !brief.design_dna) {
      dna.geometry.component_proportions = brief.layout_density;
    }
    if (brief.notes && !dna.notes) {
      dna.notes = brief.notes;
    }
    dna.updated_at = brief.updated_at || dna.updated_at;
  }

  if (attachments.length > 0) {
    dna.visual_assets.attached_asset_ids = Array.from(
      new Set([
        ...dna.visual_assets.attached_asset_ids,
        ...attachments.map((a) => a.asset_id),
      ]),
    ).slice(0, 24);
  }

  if (existingWorkspaceSystem) {
    dna.existing_design_system = existingWorkspaceSystem;
    if (
      existingWorkspaceSystem.preserved_existing_system &&
      !brief &&
      dna.source_precedence === "eren_generated"
    ) {
      dna.source_precedence = "existing_project";
      if (existingWorkspaceSystem.detected_fonts[0]) {
        dna.typography.heading_font = existingWorkspaceSystem.detected_fonts[0];
        dna.typography.body_font =
          existingWorkspaceSystem.detected_fonts[1] ?? existingWorkspaceSystem.detected_fonts[0];
      }
      if (existingWorkspaceSystem.palette_hints[0]) {
        dna.color_system.primary = existingWorkspaceSystem.palette_hints[0];
      }
      if (existingWorkspaceSystem.palette_hints[1]) {
        dna.color_system.accent = existingWorkspaceSystem.palette_hints[1];
      }
    }
  }

  return dna;
}

function isFieldLocked(lockedFields: Set<string>, fieldPath: string): boolean {
  if (lockedFields.has("*") || lockedFields.has(fieldPath)) return true;
  const dot = fieldPath.indexOf(".");
  if (dot > 0 && lockedFields.has(fieldPath.slice(0, dot))) return true;
  return false;
}

export function mergeDesignDna(input: {
  userId: string;
  projectId: string;
  existingDna: ProjectDesignDna | null;
  incoming: Record<string, unknown>;
  actor: "user" | "eren";
  allowUserOverwrite?: boolean;
  lockFields?: string[];
  unlockFields?: string[];
  existingWorkspaceSystem?: ExistingWorkspaceDesignSystem | null;
}): MergeDesignDnaResult {
  const base: ProjectDesignDna = input.existingDna
    ? structuredClone(input.existingDna)
    : createEmptyProjectDesignDna(input.userId, input.projectId);

  const locked = new Set<string>(base.user_locked_fields);
  if (Array.isArray(input.incoming.user_locked_fields)) {
    for (const f of input.incoming.user_locked_fields) {
      if (typeof f === "string" && f.trim()) locked.add(f.trim());
    }
  }
  for (const f of input.lockFields ?? []) {
    if (f.trim()) locked.add(f.trim());
  }
  if (input.actor === "user") {
    for (const f of input.unlockFields ?? []) {
      locked.delete(f.trim());
    }
  }

  const appliedFields: string[] = [];
  const preservedLockedFields: string[] = [];
  const warnings: string[] = [];

  const allowUserOverwrite = Boolean(input.allowUserOverwrite);
  const existingOwnedByUser = base.source_precedence === "user";

  const canModifyField = (fieldPath: string, currentValue: unknown): boolean => {
    if (input.actor === "user") return true;
    if (isFieldLocked(locked, fieldPath)) {
      preservedLockedFields.push(fieldPath);
      return false;
    }
    const hasCurrentValue =
      typeof currentValue === "string"
        ? currentValue.trim().length > 0
        : Array.isArray(currentValue)
          ? currentValue.length > 0
          : Boolean(currentValue);
    if (existingOwnedByUser && hasCurrentValue && !allowUserOverwrite) {
      preservedLockedFields.push(fieldPath);
      return false;
    }
    return true;
  };

  const applySection = (
    sectionName: string,
    target: Record<string, unknown>,
    patchRaw: unknown,
    stringFields: string[],
    arrayFields: string[] = [],
  ) => {
    if (!patchRaw || typeof patchRaw !== "object" || Array.isArray(patchRaw)) return;
    const patch = patchRaw as Record<string, unknown>;
    for (const key of stringFields) {
      if (typeof patch[key] === "string" && patch[key].trim()) {
        const pathKey = `${sectionName}.${key}`;
        if (canModifyField(pathKey, target[key])) {
          target[key] = sanitizeString(patch[key], 240);
          appliedFields.push(pathKey);
        }
      }
    }
    for (const key of arrayFields) {
      if (Array.isArray(patch[key])) {
        const pathKey = `${sectionName}.${key}`;
        if (canModifyField(pathKey, target[key])) {
          target[key] = sanitizeStringArray(patch[key], 20, 180);
          appliedFields.push(pathKey);
        }
      }
    }
  };

  applySection(
    "visual_identity",
    base.visual_identity as unknown as Record<string, unknown>,
    input.incoming.visual_identity,
    ["design_style", "brand_personality", "visual_mood", "target_audience"],
    ["reference_websites", "attached_visual_references"],
  );

  applySection(
    "color_system",
    base.color_system as unknown as Record<string, unknown>,
    input.incoming.color_system,
    ["primary", "secondary", "accent", "background", "surface", "text", "muted_text", "border"],
    ["gradients"],
  );
  if (
    input.incoming.color_system &&
    typeof input.incoming.color_system === "object" &&
    (input.incoming.color_system as Record<string, unknown>).semantic &&
    typeof (input.incoming.color_system as Record<string, unknown>).semantic === "object"
  ) {
    const semPatch = (input.incoming.color_system as Record<string, unknown>).semantic as Record<
      string,
      unknown
    >;
    for (const sk of ["success", "warning", "error", "info"] as const) {
      if (typeof semPatch[sk] === "string" && semPatch[sk].trim()) {
        const pathKey = `color_system.semantic.${sk}`;
        if (canModifyField(pathKey, base.color_system.semantic[sk])) {
          base.color_system.semantic[sk] = sanitizeString(semPatch[sk], 120);
          appliedFields.push(pathKey);
        }
      }
    }
  }

  applySection(
    "typography",
    base.typography as unknown as Record<string, unknown>,
    input.incoming.typography,
    ["display_font", "heading_font", "body_font", "mono_font", "type_scale"],
  );
  if (input.incoming.typography && typeof input.incoming.typography === "object") {
    const tyPatch = input.incoming.typography as Record<string, unknown>;
    if (Array.isArray(tyPatch.font_weights)) {
      const weights = sanitizeNumberArray(tyPatch.font_weights);
      if (weights.length > 0 && canModifyField("typography.font_weights", base.typography.font_weights)) {
        base.typography.font_weights = weights;
        appliedFields.push("typography.font_weights");
      }
    }
    if (tyPatch.line_heights && typeof tyPatch.line_heights === "object") {
      const lh = tyPatch.line_heights as Record<string, unknown>;
      for (const k of ["heading", "body"] as const) {
        if (typeof lh[k] === "string" && lh[k].trim()) {
          const p = `typography.line_heights.${k}`;
          if (canModifyField(p, base.typography.line_heights[k])) {
            base.typography.line_heights[k] = sanitizeString(lh[k], 40);
            appliedFields.push(p);
          }
        }
      }
    }
    if (tyPatch.letter_spacing && typeof tyPatch.letter_spacing === "object") {
      const ls = tyPatch.letter_spacing as Record<string, unknown>;
      for (const k of ["heading", "body"] as const) {
        if (typeof ls[k] === "string" && ls[k].trim()) {
          const p = `typography.letter_spacing.${k}`;
          if (canModifyField(p, base.typography.letter_spacing[k])) {
            base.typography.letter_spacing[k] = sanitizeString(ls[k], 40);
            appliedFields.push(p);
          }
        }
      }
    }
  }

  applySection(
    "geometry",
    base.geometry as unknown as Record<string, unknown>,
    input.incoming.geometry,
    ["spacing_scale", "container_width", "grid_system", "component_proportions"],
  );
  if (input.incoming.geometry && typeof input.incoming.geometry === "object") {
    const gmPatch = input.incoming.geometry as Record<string, unknown>;
    if (gmPatch.border_radius && typeof gmPatch.border_radius === "object") {
      const br = gmPatch.border_radius as Record<string, unknown>;
      for (const rk of ["sm", "md", "lg"] as const) {
        if (typeof br[rk] === "string" && br[rk].trim()) {
          const p = `geometry.border_radius.${rk}`;
          if (canModifyField(p, base.geometry.border_radius[rk])) {
            base.geometry.border_radius[rk] = sanitizeString(br[rk], 40);
            appliedFields.push(p);
          }
        }
      }
    }
    if (gmPatch.shadows && typeof gmPatch.shadows === "object") {
      const sh = gmPatch.shadows as Record<string, unknown>;
      for (const sk of ["subtle", "elevated"] as const) {
        if (typeof sh[sk] === "string" && sh[sk].trim()) {
          const p = `geometry.shadows.${sk}`;
          if (canModifyField(p, base.geometry.shadows[sk])) {
            base.geometry.shadows[sk] = sanitizeString(sh[sk], 180);
            appliedFields.push(p);
          }
        }
      }
    }
  }

  applySection(
    "visual_assets",
    base.visual_assets as unknown as Record<string, unknown>,
    input.incoming.visual_assets,
    ["icon_family", "illustration_style", "animation_style"],
    ["attached_asset_ids", "backgrounds_and_textures"],
  );

  applySection(
    "motion_language",
    base.motion_language as unknown as Record<string, unknown>,
    input.incoming.motion_language,
    [
      "duration_fast",
      "duration_base",
      "easing",
      "hover_behavior",
      "scroll_interactions",
      "page_transitions",
      "loading_states",
    ],
  );
  if (input.incoming.motion_language && typeof input.incoming.motion_language === "object") {
    const ml = input.incoming.motion_language as Record<string, unknown>;
    if (
      typeof ml.reduced_motion_supported === "boolean" &&
      canModifyField(
        "motion_language.reduced_motion_supported",
        base.motion_language.reduced_motion_supported,
      )
    ) {
      base.motion_language.reduced_motion_supported = ml.reduced_motion_supported;
      appliedFields.push("motion_language.reduced_motion_supported");
    }
  }

  if (typeof input.incoming.notes === "string") {
    if (canModifyField("notes", base.notes)) {
      base.notes = input.incoming.notes.trim().slice(0, 1200);
      appliedFields.push("notes");
    }
  }

  if (input.existingWorkspaceSystem) {
    base.existing_design_system = input.existingWorkspaceSystem;
  }

  if (input.actor === "user") {
    base.source_precedence = "user";
  } else if (!input.existingDna) {
    base.source_precedence = input.existingWorkspaceSystem?.preserved_existing_system
      ? "existing_project"
      : "eren_generated";
  }

  if (preservedLockedFields.length > 0) {
    warnings.push(
      `Preserved ${preservedLockedFields.length} user-locked or user-authored field(s): ${preservedLockedFields.slice(0, 8).join(", ")}${preservedLockedFields.length > 8 ? "…" : ""}.`,
    );
  }

  base.user_locked_fields = Array.from(locked);
  base.updated_at = new Date().toISOString();

  return {
    dna: base,
    applied_fields: appliedFields,
    preserved_locked_fields: Array.from(new Set(preservedLockedFields)),
    warnings,
  };
}

export async function inspectWorkspaceDesignSystem(input: {
  ownerId: string;
  projectId: string;
}): Promise<ExistingWorkspaceDesignSystem> {
  const rootDir = workspacePath(input.ownerId, input.projectId);
  const now = new Date().toISOString();
  const emptyResult: ExistingWorkspaceDesignSystem = {
    detected_at: now,
    framework: "unknown",
    has_tailwind: false,
    has_shadcn: false,
    css_files: [],
    token_files: [],
    detected_fonts: [],
    css_variables: {},
    palette_hints: [],
    preserved_existing_system: false,
  };

  const filePaths: string[] = [];
  const skipDirs = new Set(["node_modules", ".git", ".next", "dist", "build", "test-dist", "coverage"]);
  const walkWorkspace = async (relDir: string, depth: number): Promise<void> => {
    if (depth > 4 || filePaths.length >= 300) return;
    let items: Array<{ path: string; type: "file" | "directory" }> = [];
    try {
      items = await listWorkspace(input.ownerId, input.projectId, relDir);
    } catch {
      return;
    }
    for (const item of items) {
      if (filePaths.length >= 300) break;
      const base = path.basename(item.path);
      if (item.type === "directory") {
        if (!skipDirs.has(base)) {
          await walkWorkspace(item.path, depth + 1);
        }
      } else {
        filePaths.push(item.path);
      }
    }
  };
  await walkWorkspace("", 0);
  if (filePaths.length === 0) {
    return emptyResult;
  }
  const pkgPath = filePaths.find((p) => p === "package.json");
  let framework = "static";
  let hasTailwind = filePaths.some((p) => /^tailwind\.config\./i.test(p));
  let hasShadcn = filePaths.some((p) => p === "components.json");

  if (pkgPath) {
    try {
      const pkg = JSON.parse(
        (await readWorkspaceFile(input.ownerId, input.projectId, pkgPath)).content,
      ) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const allDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
      if (allDeps.next) framework = "nextjs";
      else if (allDeps.vite && allDeps.react) framework = "vite-react";
      else if (allDeps.react) framework = "react";
      else framework = "node";
      if (allDeps.tailwindcss) hasTailwind = true;
      if (allDeps["class-variance-authority"] || allDeps["@radix-ui/react-dialog"]) {
        hasShadcn = true;
      }
    } catch {
      // ignore invalid package.json
    }
  } else if (filePaths.some((p) => /\.html?$/i.test(p))) {
    framework = "static-html";
  }

  const cssFiles = filePaths
    .filter((p) => /\.(css|scss)$/i.test(p) && !p.includes("node_modules/"))
    .slice(0, 12);
  const tokenFiles = filePaths
    .filter((p) => /(?:tailwind\.config|tokens|theme|variables)/i.test(p))
    .slice(0, 8);
  const htmlFiles = filePaths
    .filter((p) => /(?:^|\/)index\.html?$/i.test(p) || /layout\.tsx$/i.test(p))
    .slice(0, 4);

  const cssVariables: Record<string, string> = {};
  const hexSet = new Set<string>();
  const fontSet = new Set<string>();

  for (const rel of [...cssFiles.slice(0, 5), ...tokenFiles.slice(0, 3), ...htmlFiles]) {
    try {
      const fullPath = path.join(rootDir, rel);
      const stat = await fs.lstat(fullPath).catch(() => null);
      if (!stat || !stat.isFile() || stat.size > 160_000) continue;
      const content = (await readWorkspaceFile(input.ownerId, input.projectId, rel)).content;

      const varMatches = content.matchAll(/(--[a-zA-Z0-9_-]{2,40})\s*:\s*([^;\n}]+);/g);
      for (const m of varMatches) {
        if (Object.keys(cssVariables).length < 40 && m[1] && m[2]) {
          cssVariables[m[1]] = m[2].trim().slice(0, 80);
        }
      }

      const hexMatches = content.matchAll(/#(?:[0-9a-fA-F]{3,8})\b/g);
      for (const h of hexMatches) {
        if (hexSet.size < 16) hexSet.add(h[0].toLowerCase());
      }

      const googleFontMatches = content.matchAll(/family=([A-Za-z0-9+_-]+)(?::|&|")/g);
      for (const f of googleFontMatches) {
        if (fontSet.size < 8 && f[1]) {
          fontSet.add(f[1].replaceAll("+", " "));
        }
      }

      const fontFamilyMatches = content.matchAll(/font-family\s*:\s*([^;\n}]+);/gi);
      for (const f of fontFamilyMatches) {
        if (fontSet.size < 8 && f[1]) {
          const primaryFont = f[1].split(",")[0]?.replace(/['"]/g, "").trim();
          if (primaryFont && !primaryFont.startsWith("var(") && primaryFont.length < 48) {
            fontSet.add(primaryFont);
          }
        }
      }
    } catch {
      // ignore unreadable file
    }
  }

  const preservedExistingSystem =
    Object.keys(cssVariables).length > 0 ||
    hexSet.size >= 2 ||
    hasTailwind ||
    hasShadcn ||
    cssFiles.length > 0;

  return {
    detected_at: now,
    framework,
    has_tailwind: hasTailwind,
    has_shadcn: hasShadcn,
    css_files: cssFiles,
    token_files: tokenFiles,
    detected_fonts: [...fontSet],
    css_variables: cssVariables,
    palette_hints: [...hexSet],
    preserved_existing_system: preservedExistingSystem,
  };
}
