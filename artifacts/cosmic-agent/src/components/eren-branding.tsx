import { useEffect, useState } from 'react';
import erenLoadingJson from '../assets/eren/loading.json';
import erenWaveJson from '../assets/eren/wave.json';
import { usePrefersReducedMotion } from '../icons/animation-scheduler';
import { LottiePlayer, type LottieJsonShape } from '../icons/lottie-player';

export const EREN_LOGO_DARK_SRC = '/assets/eren/logo-dark.png';
export const EREN_LOGO_LIGHT_SRC = '/assets/eren/logo-light.png';

export type TitanIconName = 'Attack Titan' | 'Colossal Titan' | 'Armored Titan';

export const TITAN_ICON_ASSETS: Record<
  TitanIconName,
  { dark: string; light: string }
> = {
  'Attack Titan': {
    dark: '/assets/eren/titans/attack-titan-dark.png',
    light: '/assets/eren/titans/attack-titan-light.png',
  },
  'Colossal Titan': {
    dark: '/assets/eren/titans/colossal-titan-dark.png',
    light: '/assets/eren/titans/colossal-titan-light.png',
  },
  'Armored Titan': {
    dark: '/assets/eren/titans/armored-titan-dark.png',
    light: '/assets/eren/titans/armored-titan-light.png',
  },
};

export function normalizeTitanName(value: unknown): TitanIconName | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().toLowerCase();
  if (trimmed === 'attack titan') return 'Attack Titan';
  if (trimmed === 'colossal titan') return 'Colossal Titan';
  if (trimmed === 'armored titan') return 'Armored Titan';
  return undefined;
}

export function resolveTitanIconSrc(
  titanName: TitanIconName,
  theme: ResolvedUiTheme,
): string {
  const entry = TITAN_ICON_ASSETS[titanName];
  return theme === 'light' ? entry.light : entry.dark;
}

const loadingAnimationData = erenLoadingJson as unknown as LottieJsonShape;
const waveAnimationData = erenWaveJson as unknown as LottieJsonShape;

export type ResolvedUiTheme = 'dark' | 'light';

export function readResolvedUiTheme(): ResolvedUiTheme {
  if (typeof document !== 'undefined') {
    const attr = document.documentElement.getAttribute('data-theme');
    if (attr === 'light') return 'light';
    if (attr === 'dark') return 'dark';
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  return 'dark';
}

export function useResolvedUiTheme(explicitTheme?: ResolvedUiTheme): ResolvedUiTheme {
  const [theme, setTheme] = useState<ResolvedUiTheme>(() => explicitTheme ?? readResolvedUiTheme());

  useEffect(() => {
    if (explicitTheme) {
      setTheme(explicitTheme);
      return;
    }
    const sync = () => setTheme(readResolvedUiTheme());
    sync();

    let observer: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
      observer = new MutationObserver(sync);
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme'],
      });
    }

    const mq =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: light)')
        : null;
    if (mq) {
      if (typeof mq.addEventListener === 'function') {
        mq.addEventListener('change', sync);
      } else if (typeof mq.addListener === 'function') {
        mq.addListener(sync);
      }
    }

    return () => {
      observer?.disconnect();
      if (mq) {
        if (typeof mq.removeEventListener === 'function') {
          mq.removeEventListener('change', sync);
        } else if (typeof mq.removeListener === 'function') {
          mq.removeListener(sync);
        }
      }
    };
  }, [explicitTheme]);

  return theme;
}

export function ErenThemeLogo({
  size = 18,
  theme: explicitTheme,
  className = '',
}: {
  size?: number;
  theme?: ResolvedUiTheme;
  className?: string;
}) {
  const theme = useResolvedUiTheme(explicitTheme);
  const src = theme === 'light' ? EREN_LOGO_LIGHT_SRC : EREN_LOGO_DARK_SRC;

  return (
    <img
      src={src}
      alt="Eren"
      width={size}
      height={size}
      className={className ? `eren-status-logo ${className}` : 'eren-status-logo'}
      data-testid="img-eren-status-logo"
      data-theme-variant={theme}
      decoding="async"
    />
  );
}

export function TitanThemeIcon({
  titanName,
  size = 16,
  theme: explicitTheme,
  className = '',
}: {
  titanName: TitanIconName;
  size?: number;
  theme?: ResolvedUiTheme;
  className?: string;
}) {
  const theme = useResolvedUiTheme(explicitTheme);
  const src = resolveTitanIconSrc(titanName, theme);

  return (
    <img
      src={src}
      alt={titanName}
      width={size}
      height={size}
      className={className ? `eren-titan-icon ${className}` : 'eren-titan-icon'}
      data-testid="img-titan-icon"
      data-titan-name={titanName}
      data-theme-variant={theme}
      decoding="async"
    />
  );
}

export function ErenLoadingAnimation({
  size = 18,
  className = '',
}: {
  size?: number;
  className?: string;
}) {
  const prefersReducedMotion = usePrefersReducedMotion();
  return (
    <LottiePlayer
      animationData={loadingAnimationData}
      size={size}
      mode="loop"
      continuous
      initialFrame={28}
      paused={prefersReducedMotion}
      className={className ? `eren-loading-lottie ${className}` : 'eren-loading-lottie'}
    />
  );
}

export function ErenActiveWaveAnimation({
  size = 26,
  className = '',
}: {
  size?: number;
  className?: string;
}) {
  const prefersReducedMotion = usePrefersReducedMotion();
  return (
    <LottiePlayer
      animationData={waveAnimationData}
      size={size}
      mode="loop"
      continuous
      initialFrame={15}
      minStrokeWidth={0.75}
      paused={prefersReducedMotion}
      className={className ? `tool-icon-wave-lottie ${className}` : 'tool-icon-wave-lottie'}
    />
  );
}
