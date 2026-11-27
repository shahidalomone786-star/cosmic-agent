import { forwardRef, type PointerEvent, useCallback, useRef } from 'react';
import type { ComposerAppearanceMode, ComposerGlassStyle } from '@/lib/composer-appearance';

export interface ComposerGlassSurfaceProps {
  appearance: ComposerAppearanceMode;
  glassStyle: ComposerGlassStyle;
}

/**
 * Shared non-re-rendering pointer tracker that updates CSS custom properties
 * (--glass-mx, --glass-my) on the optical glass host for real-time specular
 * light and rim reflections.
 */
export function useComposerGlassPointer() {
  const hostRef = useRef<HTMLDivElement | null>(null);

  const onPointerMove = useCallback((event: PointerEvent<HTMLElement>) => {
    const surface = hostRef.current;
    if (!surface) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = Math.min(100, Math.max(0, ((event.clientX - rect.left) / rect.width) * 100));
    const y = Math.min(100, Math.max(0, ((event.clientY - rect.top) / rect.height) * 100));
    surface.style.setProperty('--glass-mx', `${x.toFixed(1)}%`);
    surface.style.setProperty('--glass-my', `${y.toFixed(1)}%`);
    surface.style.setProperty('--glass-active', '1');
  }, []);

  const onPointerLeave = useCallback(() => {
    const surface = hostRef.current;
    if (!surface) return;
    surface.style.setProperty('--glass-mx', '24%');
    surface.style.setProperty('--glass-my', '12%');
    surface.style.setProperty('--glass-active', '0');
  }, []);

  return { hostRef, onPointerMove, onPointerLeave };
}

/**
 * Dedicated clipped optical glass host for the composer text box.
 * Keeps backdrop-filter, physical frost silica grain, optical chamfer bevel,
 * convex liquid meniscus, chromatic prismatic rim, and pointer-reactive
 * specular reflection cleanly isolated inside the composer border radius
 * without clipping dropdown menus or causing nested backdrop-filter glitches.
 */
export const ComposerGlassSurface = forwardRef<HTMLDivElement, ComposerGlassSurfaceProps>(
  function ComposerGlassSurface({ appearance, glassStyle }, ref) {
    if (appearance !== 'glass') {
      return null;
    }

    return (
      <div
        ref={ref}
        className="composer-glass-optics"
        data-glass-style={glassStyle}
        aria-hidden="true"
      >
        {/* Primary optical backdrop layer (blur, saturation, ND dimming) */}
        <div className="composer-glass-backdrop" />

        {/* Liquid Glass perimeter optical lensing ring (sibling, never nested) */}
        {glassStyle === 'liquid' && <div className="composer-glass-refract-ring" />}

        {/* Physical micro-etched silica frost / bead-blasted obsidian grain */}
        <div className="composer-glass-grain" />

        {/* Sculpted physical thickness chamfer bevel */}
        <div className="composer-glass-bevel" />

        {/* Curved upper convex meniscus & lower internal caustic bounce */}
        <div className="composer-glass-meniscus" />

        {/* Live pointer-reactive specular dome highlight */}
        <div className="composer-glass-specular" />

        {/* 1.5px directional chromatic prismatic / frost / smoked titanium rim */}
        <div className="composer-glass-rim" />
      </div>
    );
  },
);
