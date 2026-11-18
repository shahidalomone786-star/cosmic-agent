import { createContext, useContext, useEffect, useState } from 'react';

export const MAX_CONCURRENT_ANIMATIONS = 4;
export const MAX_LOOP_DURATION_MS = 8000;

type Listener = () => void;

const activeSlots = new Set<string>();
const listeners = new Set<Listener>();

function emit() {
  for (const listener of listeners) {
    listener();
  }
}

export const animationScheduler = {
  maxConcurrent: MAX_CONCURRENT_ANIMATIONS,
  getActiveCount(): number {
    return activeSlots.size;
  },
  getActiveIds(): string[] {
    return [...activeSlots];
  },
  isActive(id: string): boolean {
    return activeSlots.has(id);
  },
  acquire(id: string): boolean {
    if (activeSlots.has(id)) return true;
    if (activeSlots.size >= MAX_CONCURRENT_ANIMATIONS) return false;
    activeSlots.add(id);
    emit();
    return true;
  },
  release(id: string): void {
    if (activeSlots.delete(id)) {
      emit();
    }
  },
  clear(): void {
    if (activeSlots.size > 0) {
      activeSlots.clear();
      emit();
    }
  },
  subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};

/**
 * Optional override context used by /dev/icons so developers can simulate
 * prefers-reduced-motion without toggling OS accessibility settings.
 */
export const ReducedMotionOverrideContext = createContext<boolean | null>(null);

export function getSystemPrefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

export function usePrefersReducedMotion(): boolean {
  const override = useContext(ReducedMotionOverrideContext);
  const [systemPrefers, setSystemPrefers] = useState<boolean>(() => getSystemPrefersReducedMotion());

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = (event: MediaQueryListEvent) => setSystemPrefers(event.matches);
    setSystemPrefers(mql.matches);
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    }
    return undefined;
  }, []);

  return override !== null ? override : systemPrefers;
}

export function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState<boolean>(() =>
    typeof document === 'undefined' ? true : !document.hidden,
  );

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibilityChange = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);

  return visible;
}
