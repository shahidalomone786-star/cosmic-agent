import { useCallback, useEffect, useState } from 'react';

export type ComposerAppearanceMode = 'glass' | 'standard';
export type ComposerGlassStyle = 'frosted' | 'clear' | 'blur' | 'crystal';

export interface ComposerGlassModeOption {
  id: ComposerGlassStyle;
  label: string;
  tag: string;
  description: string;
}

export const COMPOSER_GLASS_MODES: readonly ComposerGlassModeOption[] = [
  {
    id: 'frosted',
    label: 'Frosted',
    tag: 'Concept',
    description: 'Tactile diffused frost with crisp double specular edge highlights.',
  },
  {
    id: 'clear',
    label: 'Clear',
    tag: 'iOS',
    description: 'Ultra-clear liquid glass with luminous rim and edge refraction.',
  },
  {
    id: 'blur',
    label: 'Blur',
    tag: 'One UI',
    description: 'Silky high-diffusion satin blur with soft velvet depth.',
  },
  {
    id: 'crystal',
    label: 'Crystal',
    tag: 'Deep',
    description: 'Sculpted tinted prism glass with layered sheen and beveled rim.',
  },
] as const;

const APPEARANCE_STORAGE_KEY = 'cosmic:composer-appearance';
const GLASS_STYLE_STORAGE_KEY = 'cosmic:composer-glass-style';
const APPEARANCE_EVENT = 'cosmic:composer-appearance-change';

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
    if (raw === 'frosted' || raw === 'clear' || raw === 'blur' || raw === 'crystal') {
      return raw;
    }
  } catch {
    // ignore storage errors
  }
  return 'frosted';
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
