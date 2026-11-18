// Code-split dynamic loader for sanitized Lottie animation JSONs.
// Guarded so Node/esbuild unit-test bundles never fail when import.meta.glob is absent.

type JsonModuleLoader = () => Promise<{ default?: unknown } & Record<string, unknown>>;

const lottieModules: Record<string, JsonModuleLoader> =
  typeof import.meta !== 'undefined' &&
  typeof (import.meta as unknown as { glob?: unknown }).glob === 'function'
    ? (
        import.meta as unknown as {
          glob: (pattern: string) => Record<string, JsonModuleLoader>;
        }
      ).glob('./packs/lottie-mit/*.json')
    : {};

const parsedCache = new Map<string, unknown>();

export async function loadLottieJson(assetId: string): Promise<unknown | null> {
  if (!assetId) return null;
  if (parsedCache.has(assetId)) {
    return parsedCache.get(assetId) ?? null;
  }
  const key = `./packs/lottie-mit/${assetId}.json`;
  const loader = lottieModules[key];
  if (!loader) return null;
  const mod = await loader();
  const data = mod && typeof mod === 'object' && 'default' in mod ? mod.default : mod;
  if (data) {
    parsedCache.set(assetId, data);
  }
  return data ?? null;
}

export function hasLottieLoader(assetId: string): boolean {
  return Boolean(lottieModules[`./packs/lottie-mit/${assetId}.json`]);
}
