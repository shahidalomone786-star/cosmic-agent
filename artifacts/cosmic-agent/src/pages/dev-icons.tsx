import { useMemo, useState } from 'react';
import { Link } from 'wouter';
import manifest from '../icons/icons.manifest.json';
import { LOTTIE_STATIC_SVG_BODIES } from '../icons/packs/lottie-mit/static-svgs';
import {
  AnimatedIcon,
  AppIcon,
  ICON_GAP_LIST,
  MAX_CONCURRENT_ANIMATIONS,
  MAX_LOOP_DURATION_MS,
  ReducedMotionOverrideContext,
  SEMANTIC_ICONS,
  type SemanticIconEntry,
} from '../icons';

type TabMode = 'pack' | 'semantic';

export default function DevIconsPage() {
  const [tab, setTab] = useState<TabMode>('pack');
  const [query, setQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [reducedMotion, setReducedMotion] = useState<boolean>(false);
  const [playAllActive, setPlayAllActive] = useState<boolean>(true);
  const [replayNonce, setReplayNonce] = useState<number>(0);

  const normalizedQuery = query.trim().toLowerCase();

  const filteredAssets = useMemo(() => {
    return manifest.assets.filter((asset) => {
      if (!normalizedQuery) return true;
      return (
        asset.id.toLowerCase().includes(normalizedQuery) ||
        asset.pack.toLowerCase().includes(normalizedQuery) ||
        asset.license.toLowerCase().includes(normalizedQuery) ||
        asset.tags.some((t) => t.toLowerCase().includes(normalizedQuery))
      );
    });
  }, [normalizedQuery]);

  const semanticEntries = useMemo(() => {
    return (Object.entries(SEMANTIC_ICONS) as Array<[string, SemanticIconEntry]>).filter(
      ([name, entry]) => {
        if (categoryFilter !== 'all' && entry.category !== categoryFilter) return false;
        if (!normalizedQuery) return true;
        return (
          name.toLowerCase().includes(normalizedQuery) ||
          entry.description.toLowerCase().includes(normalizedQuery) ||
          (entry.animatedId?.toLowerCase().includes(normalizedQuery) ?? false)
        );
      },
    );
  }, [categoryFilter, normalizedQuery]);

  return (
    <ReducedMotionOverrideContext.Provider value={reducedMotion}>
      <main
        className="min-h-screen bg-[var(--bg,#09090b)] text-[var(--text,#f4f4f5)] p-6 md:p-8 max-w-7xl mx-auto"
        data-testid="page-dev-icons"
      >
        <header className="flex flex-wrap items-center justify-between gap-4 border-b border-white/10 pb-5 mb-6">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-xs uppercase tracking-wider text-white/60">
              <Link href="/" className="inline-flex items-center gap-1.5 hover:text-white transition-colors">
                <AppIcon name="chrome.back" size={14} />
                <span>Back to workspace</span>
              </Link>
              <span>/</span>
              <span>Dev Registry</span>
            </div>
            <h1 className="text-2xl font-semibold tracking-tight flex items-center gap-2.5">
              <AppIcon name="chrome.sparkles" size={20} />
              <span>Unified Icon Registry</span>
            </h1>
            <p className="text-sm text-white/65">
              {manifest.totalAssets} sanitized MIT Lottie assets · {Object.keys(SEMANTIC_ICONS).length} semantic keys · Max {MAX_CONCURRENT_ANIMATIONS} concurrent animations · Loop cap {MAX_LOOP_DURATION_MS / 1000}s
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => setReducedMotion((v) => !v)}
              aria-pressed={reducedMotion}
              data-testid="toggle-reduced-motion"
              className={`px-3 py-1.5 rounded-md text-xs font-medium border transition-colors inline-flex items-center gap-2 ${
                reducedMotion
                  ? 'bg-amber-500/20 border-amber-400/50 text-amber-200'
                  : 'bg-white/5 border-white/15 text-white/85 hover:bg-white/10'
              }`}
            >
              <AppIcon name={reducedMotion ? 'chrome.pause' : 'chrome.play'} size={13} />
              <span>prefers-reduced-motion: {reducedMotion ? 'ON' : 'OFF'}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setPlayAllActive(true);
                setReplayNonce((n) => n + 1);
              }}
              data-testid="button-replay-icons"
              className="px-3 py-1.5 rounded-md text-xs font-medium bg-white/5 border border-white/15 text-white/85 hover:bg-white/10 inline-flex items-center gap-2"
            >
              <AppIcon name="chrome.refresh" size={13} />
              <span>Replay visible</span>
            </button>
          </div>
        </header>

        <section className="flex flex-wrap items-center justify-between gap-3 mb-6">
          <div className="inline-flex rounded-md border border-white/15 bg-white/5 p-0.5">
            <button
              type="button"
              onClick={() => setTab('pack')}
              className={`px-3 py-1.5 text-xs font-medium rounded ${tab === 'pack' ? 'bg-white/15 text-white' : 'text-white/65 hover:text-white'}`}
            >
              Pack Assets ({manifest.assets.length})
            </button>
            <button
              type="button"
              onClick={() => setTab('semantic')}
              className={`px-3 py-1.5 text-xs font-medium rounded ${tab === 'semantic' ? 'bg-white/15 text-white' : 'text-white/65 hover:text-white'}`}
            >
              Semantic Slots ({Object.keys(SEMANTIC_ICONS).length})
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {tab === 'semantic' && (
              <select
                value={categoryFilter}
                onChange={(e) => setCategoryFilter(e.target.value)}
                aria-label="Filter semantic category"
                className="px-2.5 py-1.5 rounded-md text-xs bg-white/5 border border-white/15 text-white"
              >
                <option value="all">All categories</option>
                <option value="mode">Modes</option>
                <option value="role">Roles</option>
                <option value="tool">Tools</option>
                <option value="state">States</option>
                <option value="chrome">Chrome</option>
                <option value="empty">Empty</option>
                <option value="loading">Loading</option>
              </select>
            )}
            <label className="relative inline-flex items-center">
              <span className="sr-only">Search icons</span>
              <AppIcon name="chrome.search" size={14} className="absolute left-2.5 text-white/50 pointer-events-none" />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search id, tag, license, or role…"
                className="pl-8 pr-3 py-1.5 rounded-md text-xs bg-white/5 border border-white/15 text-white placeholder:text-white/40 w-64"
              />
            </label>
          </div>
        </section>

        {tab === 'pack' ? (
          <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3" data-testid="grid-pack-icons">
            {filteredAssets.map((asset) => {
              const svgBody = LOTTIE_STATIC_SVG_BODIES[asset.id];
              return (
                <article
                  key={`${asset.id}-${replayNonce}`}
                  className="rounded-lg border border-white/10 bg-white/[0.03] p-3.5 flex flex-col gap-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <strong className="text-sm font-mono block">{asset.id}</strong>
                      <small className="text-[11px] text-white/55">
                        {asset.pack} · {asset.colorMode} · {(asset.size / 1024).toFixed(1)} KB
                      </small>
                    </div>
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-white/10 text-white/75">
                      {asset.loop ? 'loop' : 'once'}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <div className="flex flex-col items-center justify-center rounded border border-white/10 bg-black/25 py-3 gap-1.5">
                      <AppIcon name={asset.id} size={22} svgBodyOverride={svgBody} />
                      <span className="text-[10px] text-white/50">Static SVG</span>
                    </div>
                    <div className="flex flex-col items-center justify-center rounded border border-white/10 bg-black/25 py-3 gap-1.5">
                      <AnimatedIcon
                        name={asset.id}
                        assetIdOverride={asset.id}
                        staticSvgOverride={svgBody}
                        state={playAllActive ? 'running' : 'idle'}
                        mode={asset.loop ? 'loop' : 'once'}
                        size={22}
                      />
                      <span className="text-[10px] text-white/50">
                        {reducedMotion ? 'Static (reduced)' : 'Animated'}
                      </span>
                    </div>
                  </div>

                  <div className="text-[11px] text-white/60 space-y-0.5">
                    <div>License: {asset.license}</div>
                    <div>
                      {asset.fps} fps · {asset.durationSec}s · {asset.viewBox}
                    </div>
                    {'sanitizedNotes' in asset && asset.sanitizedNotes && (
                      <div className="text-amber-300/80 truncate" title={String(asset.sanitizedNotes)}>
                        {String(asset.sanitizedNotes)}
                      </div>
                    )}
                  </div>
                </article>
              );
            })}
          </section>
        ) : (
          <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3" data-testid="grid-semantic-icons">
            {semanticEntries.map(([name, entry]) => (
              <article
                key={`${name}-${replayNonce}`}
                className="rounded-lg border border-white/10 bg-white/[0.03] p-3.5 flex items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <strong className="text-xs font-mono block truncate">{name}</strong>
                  <small className="text-[11px] text-white/60 block truncate">{entry.description}</small>
                  <small className="text-[10px] text-white/45 block">
                    pack: {entry.animatedId ? `lottie-mit (${entry.animatedId}) + lucide` : 'lucide-react (ISC fallback)'}
                  </small>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <div className="p-2 rounded border border-white/10 bg-black/25" title="Static AppIcon">
                    <AppIcon name={name} size={18} />
                  </div>
                  {entry.animatedId && (
                    <div className="p-2 rounded border border-white/10 bg-black/25" title="AnimatedIcon">
                      <AnimatedIcon
                        name={name}
                        state={playAllActive ? 'running' : 'idle'}
                        mode={entry.defaultMode ?? 'once'}
                        size={18}
                      />
                    </div>
                  )}
                </div>
              </article>
            ))}
          </section>
        )}

        <section className="mt-8 rounded-lg border border-white/10 bg-white/[0.02] p-4 space-y-2">
          <h2 className="text-sm font-semibold">Coverage &amp; Gap Report</h2>
          <ul className="space-y-1.5 text-xs text-white/70">
            {ICON_GAP_LIST.map((gap) => (
              <li key={gap.area}>
                <strong className="text-white/90">{gap.area}:</strong> {gap.reason} —{' '}
                <span className="text-white/60">{gap.currentResolution}</span>
              </li>
            ))}
          </ul>
        </section>
      </main>
    </ReducedMotionOverrideContext.Provider>
  );
}
