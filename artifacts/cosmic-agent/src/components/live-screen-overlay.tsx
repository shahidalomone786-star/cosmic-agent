import { useEffect, useRef, useState } from 'react';

export interface OverlayBoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LiveOverlayState {
  viewport: { width: number; height: number };
  activeTabId: string;
  cursor?: { x: number; y: number; timestamp: string };
  lastClick?: {
    x: number;
    y: number;
    button: 'left' | 'right' | 'middle';
    clickCount: number;
    label?: string;
    timestamp: string;
  };
  scroll?: {
    direction: 'down' | 'up' | 'left' | 'right' | 'top' | 'bottom';
    deltaX: number;
    deltaY: number;
    scrollX: number;
    scrollY: number;
    timestamp: string;
  };
  drag?: {
    fromX: number;
    fromY: number;
    toX: number;
    toY: number;
    label?: string;
    timestamp: string;
  };
  keyboard?: {
    kind: 'type' | 'fill' | 'press' | 'shortcut';
    label: string;
    isSensitive?: boolean;
    timestamp: string;
  };
  activeInputElement?: {
    tag: string;
    role: string;
    accessibleName: string;
    inputType?: string;
    isSensitive: boolean;
    boundingBox: OverlayBoundingBox;
  } | null;
  navigation?: {
    url: string;
    title: string;
    transitionType:
      | 'navigate'
      | 'back'
      | 'forward'
      | 'refresh'
      | 'tab_switch'
      | 'tab_open'
      | 'page_load';
    timestamp: string;
  };
  updatedAt?: string;
}

export function mapViewportToDisplay(
  coord: { x: number; y: number },
  viewport: { width: number; height: number },
  renderSize: { width: number; height: number },
): { x: number; y: number; scaleX: number; scaleY: number } {
  const vw = Math.max(1, viewport.width);
  const vh = Math.max(1, viewport.height);
  const scaleX = renderSize.width / vw;
  const scaleY = renderSize.height / vh;
  return {
    x: coord.x * scaleX,
    y: coord.y * scaleY,
    scaleX,
    scaleY,
  };
}

export function mapDisplayToViewport(
  displayCoord: { x: number; y: number },
  viewport: { width: number; height: number },
  renderSize: { width: number; height: number },
): { x: number; y: number } {
  const rw = Math.max(1, renderSize.width);
  const rh = Math.max(1, renderSize.height);
  const clampedX = Math.max(0, Math.min(rw, displayCoord.x));
  const clampedY = Math.max(0, Math.min(rh, displayCoord.y));
  return {
    x: Math.round((clampedX / rw) * viewport.width),
    y: Math.round((clampedY / rh) * viewport.height),
  };
}

interface LiveScreenOverlayProps {
  overlay: LiveOverlayState | null;
  viewport: { width: number; height: number };
  visible?: boolean;
  interactive?: boolean;
  activeTabTitle?: string;
  onViewportClick?: (x: number, y: number, button: 'left' | 'right', doubleClick: boolean) => void;
  onViewportWheel?: (deltaY: number) => void;
}

export function LiveScreenOverlay({
  overlay,
  viewport,
  visible = true,
  interactive = false,
  activeTabTitle,
  onViewportClick,
  onViewportWheel,
}: LiveScreenOverlayProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [renderSize, setRenderSize] = useState<{ width: number; height: number }>({
    width: viewport.width,
    height: viewport.height,
  });
  const [hoverPos, setHoverPos] = useState<{ x: number; y: number } | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const update = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setRenderSize({ width: rect.width, height: rect.height });
      }
    };
    update();

    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(() => update());
      observer.observe(el);
      return () => observer.disconnect();
    }
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  const vp = overlay?.viewport?.width && overlay?.viewport?.height ? overlay.viewport : viewport;
  const nowMs = Date.now();
  const isFresh = (iso?: string, maxAgeMs = 15_000) => {
    if (!iso) return false;
    const ts = new Date(iso).getTime();
    return Number.isFinite(ts) && nowMs - ts <= maxAgeMs;
  };

  const cursorPos = overlay?.cursor
    ? mapViewportToDisplay(overlay.cursor, vp, renderSize)
    : null;
  const clickPos = overlay?.lastClick
    ? mapViewportToDisplay(overlay.lastClick, vp, renderSize)
    : null;
  const dragFrom = overlay?.drag
    ? mapViewportToDisplay({ x: overlay.drag.fromX, y: overlay.drag.fromY }, vp, renderSize)
    : null;
  const dragTo = overlay?.drag
    ? mapViewportToDisplay({ x: overlay.drag.toX, y: overlay.drag.toY }, vp, renderSize)
    : null;
  const activeBox = overlay?.activeInputElement?.boundingBox
    ? {
        ...mapViewportToDisplay(overlay.activeInputElement.boundingBox, vp, renderSize),
        width:
          overlay.activeInputElement.boundingBox.width *
          (renderSize.width / Math.max(1, vp.width)),
        height:
          overlay.activeInputElement.boundingBox.height *
          (renderSize.height / Math.max(1, vp.height)),
      }
    : null;

  const handleClick = (
    event: React.MouseEvent<HTMLDivElement>,
    doubleClick: boolean,
  ) => {
    if (!interactive || !onViewportClick || !containerRef.current) return;
    const rect = containerRef.current.getBoundingClientRect();
    const mapped = mapDisplayToViewport(
      { x: event.clientX - rect.left, y: event.clientY - rect.top },
      vp,
      { width: rect.width, height: rect.height },
    );
    onViewportClick(mapped.x, mapped.y, event.button === 2 ? 'right' : 'left', doubleClick);
  };

  return (
    <div
      ref={containerRef}
      data-testid="live-screen-overlay"
      data-viewport-width={vp.width}
      data-viewport-height={vp.height}
      data-render-width={Math.round(renderSize.width)}
      data-render-height={Math.round(renderSize.height)}
      className={`absolute inset-0 select-none overflow-hidden ${
        interactive ? 'cursor-crosshair' : 'pointer-events-none'
      }`}
      onClick={(e) => {
        if (e.detail === 2) return;
        handleClick(e, false);
      }}
      onDoubleClick={(e) => handleClick(e, true)}
      onContextMenu={(e) => {
        if (!interactive) return;
        e.preventDefault();
        handleClick(e, false);
      }}
      onMouseMove={(e) => {
        if (!interactive || !containerRef.current) return;
        const rect = containerRef.current.getBoundingClientRect();
        const mapped = mapDisplayToViewport(
          { x: e.clientX - rect.left, y: e.clientY - rect.top },
          vp,
          { width: rect.width, height: rect.height },
        );
        setHoverPos(mapped);
      }}
      onMouseLeave={() => setHoverPos(null)}
      onWheel={(e) => {
        if (!interactive || !onViewportWheel) return;
        onViewportWheel(e.deltaY);
      }}
    >
      {visible && (
        <>
          <svg
            className="pointer-events-none absolute inset-0 h-full w-full"
            viewBox={`0 0 ${Math.max(1, renderSize.width)} ${Math.max(1, renderSize.height)}`}
          >
            <defs>
              <marker
                id="cockpit-drag-arrow"
                markerWidth="8"
                markerHeight="8"
                refX="6"
                refY="4"
                orient="auto"
              >
                <path d="M0,0 L8,4 L0,8 z" fill="#f59e0b" />
              </marker>
            </defs>

            {activeBox && (
              <g data-testid="overlay-active-input">
                <rect
                  x={Math.max(0, activeBox.x - 2)}
                  y={Math.max(0, activeBox.y - 2)}
                  width={Math.max(8, activeBox.width + 4)}
                  height={Math.max(8, activeBox.height + 4)}
                  rx={4}
                  fill="rgba(56, 189, 248, 0.12)"
                  stroke="#38bdf8"
                  strokeWidth={1.5}
                  strokeDasharray={
                    overlay?.activeInputElement?.isSensitive ? '4 2' : undefined
                  }
                />
              </g>
            )}

            {dragFrom && dragTo && (
              <g data-testid="overlay-drag-vector">
                <line
                  x1={dragFrom.x}
                  y1={dragFrom.y}
                  x2={dragTo.x}
                  y2={dragTo.y}
                  stroke="#f59e0b"
                  strokeWidth={2.5}
                  markerEnd="url(#cockpit-drag-arrow)"
                />
                <circle
                  cx={dragFrom.x}
                  cy={dragFrom.y}
                  r={4.5}
                  fill="#09090b"
                  stroke="#f59e0b"
                  strokeWidth={2}
                />
              </g>
            )}

            {clickPos && (
              <g data-testid="overlay-click-indicator">
                <circle
                  cx={clickPos.x}
                  cy={clickPos.y}
                  r={isFresh(overlay?.lastClick?.timestamp, 4_000) ? 16 : 11}
                  fill={
                    overlay?.lastClick?.button === 'right'
                      ? 'rgba(168, 85, 247, 0.18)'
                      : 'rgba(16, 185, 129, 0.18)'
                  }
                  stroke={
                    overlay?.lastClick?.button === 'right' ? '#c084fc' : '#34d399'
                  }
                  strokeWidth={2}
                />
                {overlay?.lastClick?.clickCount && overlay.lastClick.clickCount >= 2 && (
                  <circle
                    cx={clickPos.x}
                    cy={clickPos.y}
                    r={22}
                    fill="none"
                    stroke="#34d399"
                    strokeWidth={1.25}
                    strokeDasharray="3 3"
                  />
                )}
              </g>
            )}

            {cursorPos && (
              <g data-testid="overlay-cursor-indicator">
                <circle
                  cx={cursorPos.x}
                  cy={cursorPos.y}
                  r={5}
                  fill="#fafafa"
                  stroke="#09090b"
                  strokeWidth={1.75}
                />
              </g>
            )}
          </svg>

          {activeBox && overlay?.activeInputElement && (
            <div
              className="pointer-events-none absolute rounded bg-sky-950/90 px-1.5 py-0.5 font-mono text-[10px] text-sky-200 ring-1 ring-sky-400/50"
              style={{
                left: Math.min(
                  Math.max(4, activeBox.x),
                  Math.max(4, renderSize.width - 180),
                ),
                top: Math.max(4, activeBox.y - 20),
              }}
            >
              {overlay.activeInputElement.isSensitive
                ? 'Sensitive field (redacted)'
                : `Input: ${overlay.activeInputElement.accessibleName || overlay.activeInputElement.tag}`}
            </div>
          )}

          {clickPos && overlay?.lastClick && (
            <div
              data-testid="overlay-click-badge"
              className="pointer-events-none absolute rounded bg-zinc-950/90 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300 ring-1 ring-emerald-500/40 tabular-nums"
              style={{
                left: Math.min(
                  Math.max(6, clickPos.x + 14),
                  Math.max(6, renderSize.width - 170),
                ),
                top: Math.min(
                  Math.max(6, clickPos.y - 12),
                  Math.max(6, renderSize.height - 26),
                ),
              }}
            >
              {overlay.lastClick.clickCount >= 2
                ? 'DBL'
                : overlay.lastClick.button === 'right'
                  ? 'R-CLICK'
                  : 'CLICK'}{' '}
              ({Math.round(overlay.lastClick.x)}, {Math.round(overlay.lastClick.y)})
            </div>
          )}

          <div className="pointer-events-none absolute bottom-2 left-2 right-2 flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono">
            <div className="flex flex-wrap items-center gap-1.5">
              {activeTabTitle && (
                <span className="rounded bg-zinc-950/85 px-2 py-0.5 text-zinc-200 ring-1 ring-white/15">
                  Tab: {activeTabTitle.slice(0, 32)}
                </span>
              )}
              {overlay?.scroll && (
                <span
                  data-testid="overlay-scroll-indicator"
                  className="rounded bg-zinc-950/85 px-2 py-0.5 text-amber-200 ring-1 ring-amber-400/35 tabular-nums"
                >
                  Scroll {overlay.scroll.direction} ({Math.abs(Math.round(overlay.scroll.deltaY || overlay.scroll.deltaX))}px)
                </span>
              )}
              {overlay?.keyboard && (
                <span
                  data-testid="overlay-keyboard-indicator"
                  className="rounded bg-zinc-950/85 px-2 py-0.5 text-cyan-200 ring-1 ring-cyan-400/35"
                >
                  {overlay.keyboard.isSensitive
                    ? 'Key: [REDACTED]'
                    : `Key (${overlay.keyboard.kind}): ${overlay.keyboard.label}`}
                </span>
              )}
              {overlay?.navigation && isFresh(overlay.navigation.timestamp, 12_000) && (
                <span
                  data-testid="overlay-navigation-indicator"
                  className="rounded bg-zinc-950/85 px-2 py-0.5 text-emerald-200 ring-1 ring-emerald-400/35"
                >
                  {overlay.navigation.transitionType.toUpperCase()}: {overlay.navigation.url.slice(0, 44)}
                </span>
              )}
            </div>

            {hoverPos && (
              <span className="rounded bg-zinc-950/85 px-2 py-0.5 text-zinc-300 ring-1 ring-white/15 tabular-nums">
                {hoverPos.x}, {hoverPos.y}
              </span>
            )}
          </div>
        </>
      )}
    </div>
  );
}
