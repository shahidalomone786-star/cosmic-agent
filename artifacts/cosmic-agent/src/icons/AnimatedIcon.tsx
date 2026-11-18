import { lazy, Suspense, useEffect, useId, useRef, useState } from 'react';
import { AppIcon, type IconTone } from './AppIcon';
import {
  animationScheduler,
  useDocumentVisible,
  usePrefersReducedMotion,
} from './animation-scheduler';
import { loadLottieJson } from './lottie-loader';
import type { LottieJsonShape } from './lottie-player';
import { resolveSemanticIcon, type SemanticIconName } from './semantic-map';

const LazyLottiePlayer = lazy(() => import('./lottie-player'));

export type AnimatedIconState =
  | 'idle'
  | 'running'
  | 'continuing'
  | 'loading'
  | 'paused'
  | 'success'
  | 'error'
  | 'empty'
  | 'active';

export interface AnimatedIconProps {
  /** Semantic icon name or direct pack asset ID */
  name: SemanticIconName | (string & {});
  /** Semantic state. Animation plays ONLY when work is running, continuing, or loading. */
  state?: AnimatedIconState;
  /** Play once or loop (loop capped at 8s max). Defaults to manifest/semantic map preference or 'once'. */
  mode?: 'once' | 'loop';
  size?: number;
  tone?: IconTone;
  label?: string;
  strokeWidth?: number;
  className?: string;
  /** Explicit override to force static fallback (useful in SSR or tests). */
  disableAnimation?: boolean;
  /** Direct animation asset ID override (used by /dev/icons gallery). */
  assetIdOverride?: string;
  /** Optional static SVG markup override while loading or when reduced motion is active. */
  staticSvgOverride?: string;
}

function isAnimatableState(state: AnimatedIconState): boolean {
  return state === 'running' || state === 'continuing' || state === 'loading';
}

export function AnimatedIcon({
  name,
  state = 'idle',
  mode,
  size = 16,
  tone = 'default',
  label,
  strokeWidth = 1.5,
  className = '',
  disableAnimation = false,
  assetIdOverride,
  staticSvgOverride,
}: AnimatedIconProps) {
  const slotId = useId();
  const hostRef = useRef<HTMLSpanElement | null>(null);

  const entry = resolveSemanticIcon(name);
  const assetId = assetIdOverride ?? entry?.animatedId ?? '';
  const resolvedMode = mode ?? entry?.defaultMode ?? 'once';

  const prefersReducedMotion = usePrefersReducedMotion();
  const docVisible = useDocumentVisible();
  const [inViewport, setInViewport] = useState<boolean>(() => typeof IntersectionObserver === 'undefined');
  const [hasSlot, setHasSlot] = useState<boolean>(false);
  const [lottieData, setLottieData] = useState<LottieJsonShape | null>(null);
  const [finished, setFinished] = useState<boolean>(false);

  const wantsAnimation =
    !disableAnimation &&
    Boolean(assetId) &&
    isAnimatableState(state) &&
    !prefersReducedMotion &&
    docVisible &&
    inViewport &&
    !finished;

  // Reset completion when key inputs change (e.g. state transitions to running or replay triggered)
  useEffect(() => {
    setFinished(false);
  }, [name, state, assetId, resolvedMode]);

  // Track viewport visibility via IntersectionObserver
  useEffect(() => {
    const el = hostRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setInViewport(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const isVis = entries.some((item) => item.isIntersecting);
        setInViewport(isVis);
      },
      { threshold: 0.05 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Coordinate with global max-4 simultaneous animation budget
  useEffect(() => {
    if (!wantsAnimation) {
      animationScheduler.release(slotId);
      setHasSlot(false);
      return;
    }
    const acquired = animationScheduler.acquire(slotId);
    setHasSlot(acquired);
    if (!acquired) {
      const unsub = animationScheduler.subscribe(() => {
        if (animationScheduler.acquire(slotId)) {
          setHasSlot(true);
        }
      });
      return () => {
        unsub();
        animationScheduler.release(slotId);
      };
    }
    return () => {
      animationScheduler.release(slotId);
    };
  }, [wantsAnimation, slotId]);

  // Lazy-load the Lottie JSON chunk ONLY when eligible to play
  useEffect(() => {
    if (!wantsAnimation || !hasSlot || !assetId) return;
    let cancelled = false;
    void loadLottieJson(assetId).then((data) => {
      if (!cancelled && data && typeof data === 'object') {
        setLottieData(data as LottieJsonShape);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [wantsAnimation, hasSlot, assetId]);

  const staticFallback = (
    <AppIcon
      name={name}
      size={size}
      tone={tone}
      label={label}
      strokeWidth={strokeWidth}
      className={className}
      svgBodyOverride={staticSvgOverride}
    />
  );

  const shouldRenderPlayer = Boolean(wantsAnimation && hasSlot && lottieData);

  return (
    <span
      ref={hostRef}
      className="cosmic-animated-icon-host"
      style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', lineHeight: 0 }}
      data-icon-animated={shouldRenderPlayer ? 'true' : 'false'}
      data-reduced-motion={prefersReducedMotion ? 'true' : 'false'}
    >
      {shouldRenderPlayer && lottieData ? (
        <Suspense fallback={staticFallback}>
          <LazyLottiePlayer
            animationData={lottieData}
            size={size}
            mode={resolvedMode}
            paused={!docVisible || !inViewport}
            className={className}
            label={label}
            onComplete={() => {
              animationScheduler.release(slotId);
              setHasSlot(false);
              if (resolvedMode === 'loop' || resolvedMode === 'once') {
                setFinished(true);
              }
            }}
          />
        </Suspense>
      ) : (
        staticFallback
      )}
    </span>
  );
}
