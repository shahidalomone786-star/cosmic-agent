import { useCallback, useEffect, useState } from 'react';

export type ComposerAppearanceMode = 'glass' | 'standard';
export type ComposerGlassStyle = 'noir' | 'liquid' | 'frosted' | 'clear' | 'blur' | 'crystal';

export const DEFAULT_COMPOSER_GLASS_STYLE: ComposerGlassStyle = 'noir';

export interface ComposerGlassModeOption {
  id: ComposerGlassStyle;
  label: string;
  subtitle: string;
  tag: string;
  description: string;
  featured?: boolean;
}

export const COMPOSER_GLASS_MODES: readonly ComposerGlassModeOption[] = [
  {
    id: 'noir',
    label: 'Dark Glassmorphism',
    subtitle: 'Noir Glass',
    tag: 'Default',
    description: 'Smoked obsidian ND glass with dimmed backdrop refraction, micro-etched matte grain, and titanium hairline rim.',
    featured: true,
  },
  {
    id: 'liquid',
    label: 'Liquid Glass',
    subtitle: 'Refractive Glassmorphism',
    tag: 'Refractive',
    description: 'High-clarity optical quartz lens with prismatic chromatic rim, chamfered refraction bevel, and live meniscus caustics.',
    featured: true,
  },
  {
    id: 'frosted',
    label: 'Frosted Glassmorphism',
    subtitle: 'Soft Frosted Glass',
    tag: 'Soft Frosted',
    description: 'Heavy acid-etched soft frost diffusion with fine silica micro-grain texture and velvety milky-white perimeter.',
    featured: true,
  },
  {
    id: 'clear',
    label: 'Clear',
    subtitle: 'iOS Glass',
    tag: 'iOS',
    description: 'Ultra-clear translucent glass with luminous razor edge highlights.',
  },
  {
    id: 'blur',
    label: 'Blur',
    subtitle: 'One UI Satin',
    tag: 'One UI',
    description: 'Silky high-diffusion satin blur with soft velvet perimeter depth.',
  },
  {
    id: 'crystal',
    label: 'Crystal',
    subtitle: 'Sapphire Prism',
    tag: 'Deep',
    description: 'Sculpted cool-tinted prism glass with layered sheen and beveled sapphire rim.',
  },
] as const;

const VALID_GLASS_STYLES = new Set<ComposerGlassStyle>([
  'noir',
  'liquid',
  'frosted',
  'clear',
  'blur',
  'crystal',
]);

const APPEARANCE_STORAGE_KEY = 'cosmic:composer-appearance';
// v2 key ensures Dark Glassmorphism / Noir Glass activates as the new default cleanly
const GLASS_STYLE_STORAGE_KEY = 'cosmic:composer-glass-style:v2';
const APPEARANCE_EVENT = 'cosmic:composer-appearance-change';

function isValidGlassStyle(value: string | null): value is ComposerGlassStyle {
  return value !== null && VALID_GLASS_STYLES.has(value as ComposerGlassStyle);
}

function readStoredAppearance(): ComposerAppearanceMode {
  try {
    const raw = localStorage.getItem(APPEARANCE_STORAGE_KEY);
    return raw === 'standard' ? 'standard' : 'glass';
  } catch {
    return 'glass';
  }
}

function readStoredGlassStyle(): ComposerGlassStyle {
  try {
    const raw = localStorage.getItem(GLASS_STYLE_STORAGE_KEY);
    if (isValidGlassStyle(raw)) {
      return raw;
    }
  } catch {
    // ignore storage errors
  }
  return DEFAULT_COMPOSER_GLASS_STYLE;
}

function broadcastAppearanceChange(
  appearance: ComposerAppearanceMode,
  glassStyle: ComposerGlassStyle,
): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent(APPEARANCE_EVENT, {
      detail: { appearance, glassStyle },
    }),
  );
}

export function useComposerAppearance() {
  const [appearance, setAppearanceState] = useState<ComposerAppearanceMode>(readStoredAppearance);
  const [glassStyle, setGlassStyleState] = useState<ComposerGlassStyle>(readStoredGlassStyle);

  useEffect(() => {
    const onCustomUpdate = (event: Event) => {
      const detail = (event as CustomEvent<{
        appearance?: ComposerAppearanceMode;
        glassStyle?: ComposerGlassStyle;
      }>).detail;
      if (detail?.appearance) setAppearanceState(detail.appearance);
      if (detail?.glassStyle) setGlassStyleState(detail.glassStyle);
    };

    const onStorage = (event: StorageEvent) => {
      if (event.key === APPEARANCE_STORAGE_KEY) {
        setAppearanceState(readStoredAppearance());
      } else if (event.key === GLASS_STYLE_STORAGE_KEY) {
        setGlassStyleState(readStoredGlassStyle());
      }
    };

    window.addEventListener(APPEARANCE_EVENT, onCustomUpdate);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(APPEARANCE_EVENT, onCustomUpdate);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const setAppearance = useCallback(
    (next: ComposerAppearanceMode) => {
      setAppearanceState(next);
      try {
        localStorage.setItem(APPEARANCE_STORAGE_KEY, next);
      } catch {
        // ignore storage errors
      }
      broadcastAppearanceChange(next, readStoredGlassStyle());
    },
    [],
  );

  const setGlassStyle = useCallback(
    (next: ComposerGlassStyle) => {
      setGlassStyleState(next);
      try {
        localStorage.setItem(GLASS_STYLE_STORAGE_KEY, next);
      } catch {
        // ignore storage errors
      }
      broadcastAppearanceChange(readStoredAppearance(), next);
    },
    [],
  );

  return {
    appearance,
    glassStyle,
    setAppearance,
    setGlassStyle,
  };
}
