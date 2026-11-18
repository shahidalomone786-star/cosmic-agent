import { useEffect, useState } from 'react';

const BROWSER_ERROR_EVENT = 'cosmic-agent-browser-error';
const MAX_CAPTURED_REPORTS = 25;

type BrowserHttpDetails = {
  method?: string;
  url?: string;
  status?: number;
  statusText?: string;
  responseHeaders?: string;
  responseBody?: string;
};

type BrowserErrorDetails = {
  source?: string;
  fileName?: string;
  lineNumber?: number;
  columnNumber?: number;
  componentStack?: string;
  rawEventMessage?: string;
  http?: BrowserHttpDetails;
};

type BrowserErrorEventDetail = {
  error: unknown;
  details?: BrowserErrorDetails;
};

type BrowserErrorReport = {
  id: string;
  fingerprint: string;
  capturedAt: string;
  source: string;
  type: string;
  message: string;
  stack: string;
  raw: string;
  details: BrowserErrorDetails;
};

function isDevEnvironment(): boolean {
  try {
    return typeof import.meta !== 'undefined' && Boolean(import.meta.env?.DEV);
  } catch {
    return false;
  }
}

function isBenignError(error: unknown, details?: BrowserErrorDetails): boolean {
  if (error instanceof DOMException && error.name === 'AbortError') return true;
  if (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError'
  ) {
    return true;
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : details?.rawEventMessage ?? '';
  if (
    message.includes('ResizeObserver loop limit exceeded') ||
    message.includes('ResizeObserver loop completed with undelivered notifications')
  ) {
    return true;
  }
  const httpStatus = details?.http?.status;
  const httpUrl = details?.http?.url ?? '';
  if (
    httpStatus === 401 ||
    (httpUrl.startsWith('/api/auth/') && (httpStatus === 400 || httpStatus === 409))
  ) {
    return true;
  }
  return false;
}

function rawValue(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'string') return value;
  if (value instanceof Error) {
    return value.stack ? `${value.name}: ${value.message}\n${value.stack}` : `${value.name}: ${value.message}`;
  }
  if (typeof value === 'function' || typeof value === 'symbol') {
    return String(value);
  }
  try {
    const serialized = JSON.stringify(value, null, 2);
    return serialized ?? String(value);
  } catch {
    return String(value);
  }
}

function errorReport(detail: BrowserErrorEventDetail): BrowserErrorReport {
  const error = detail.error;
  const errorObject = error instanceof Error ? error : undefined;
  const raw = rawValue(error);
  const source = detail.details?.source ?? 'browser';
  const type = errorObject?.name ?? (error === null ? 'null' : typeof error);
  const message = errorObject?.message || (typeof error === 'string' ? error : raw);
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    fingerprint: `${source}:${type}:${message}`,
    capturedAt: new Date().toISOString(),
    source,
    type,
    message,
    stack: errorObject?.stack ?? raw,
    raw,
    details: detail.details ?? {},
  };
}

function scheduleMicrotask(fn: () => void): void {
  if (typeof queueMicrotask === 'function') {
    queueMicrotask(fn);
    return;
  }
  void Promise.resolve().then(fn);
}

export function reportBrowserError(error: unknown, details?: BrowserErrorDetails): void {
  if (typeof window === 'undefined' || !isDevEnvironment()) return;
  if (isBenignError(error, details)) return;
  scheduleMicrotask(() => {
    if (typeof window === 'undefined') return;
    window.dispatchEvent(
      new CustomEvent<BrowserErrorEventDetail>(BROWSER_ERROR_EVENT, {
        detail: { error, details },
      }),
    );
  });
}

function BrowserErrorReportView({
  report,
  onDismiss,
}: {
  report: BrowserErrorReport;
  onDismiss: (id: string) => void;
}) {
  const http = report.details.http;
  return (
    <article className="border-t border-red-500/30 pt-3 text-xs font-mono text-red-100">
      <div className="mb-1.5 flex items-start justify-between gap-2">
        <div className="font-semibold text-red-200 break-words">
          {report.type}: {report.message}
        </div>
        <button
          type="button"
          onClick={() => onDismiss(report.id)}
          className="shrink-0 rounded border border-red-400/40 px-2 py-0.5 text-[11px] text-red-200 hover:bg-red-500/20"
          aria-label="Dismiss error"
        >
          Dismiss
        </button>
      </div>
      <pre className="my-1.5 whitespace-pre-wrap break-words rounded bg-black/40 p-2 text-[11px] leading-relaxed text-red-100/90">
        {`SOURCE: ${report.source}
CAPTURED: ${report.capturedAt}
FILE: ${report.details.fileName ?? '(not provided)'}
LINE: ${report.details.lineNumber ?? '(not provided)'}
COLUMN: ${report.details.columnNumber ?? '(not provided)'}

FULL STACK:
${report.stack}

RAW BROWSER ERROR:
${report.raw}`}
      </pre>
      {report.details.rawEventMessage !== undefined && (
        <pre className="my-1.5 whitespace-pre-wrap break-words rounded bg-black/40 p-2 text-[11px] text-red-100/90">
          {`RAW EVENT MESSAGE:
${report.details.rawEventMessage}`}
        </pre>
      )}
      {report.details.componentStack !== undefined && (
        <pre className="my-1.5 whitespace-pre-wrap break-words rounded bg-black/40 p-2 text-[11px] text-red-100/90">
          {`REACT COMPONENT STACK:
${report.details.componentStack}`}
        </pre>
      )}
      {http && (
        <pre className="my-1.5 whitespace-pre-wrap break-words rounded bg-black/40 p-2 text-[11px] text-red-100/90">
          {`HTTP REQUEST:
METHOD: ${http.method ?? '(not provided)'}
URL: ${http.url ?? '(not provided)'}
HTTP RESPONSE:
STATUS: ${http.status ?? '(not provided)'}
STATUS TEXT: ${http.statusText ?? '(not provided)'}
HEADERS:
${http.responseHeaders ?? '(not provided)'}
RAW RESPONSE BODY:
${http.responseBody ?? '(not provided)'}`}
        </pre>
      )}
    </article>
  );
}

export function BrowserErrorOverlay() {
  const [reports, setReports] = useState<BrowserErrorReport[]>([]);

  useEffect(() => {
    if (!isDevEnvironment()) return;

    const onReportedError = (event: Event) => {
      const detail = (event as CustomEvent<BrowserErrorEventDetail>).detail;
      if (!detail) return;
      const next = errorReport(detail);
      setReports((current) => {
        if (current.some((entry) => entry.fingerprint === next.fingerprint)) {
          return current;
        }
        return [...current.slice(-(MAX_CAPTURED_REPORTS - 1)), next];
      });
    };
    const onWindowError = (event: ErrorEvent) => {
      const candidate = event.error ?? event.message;
      if (!candidate) return;
      reportBrowserError(candidate, {
        source: 'window.error',
        fileName: event.filename,
        lineNumber: event.lineno,
        columnNumber: event.colno,
        rawEventMessage: event.message,
      });
    };
    const onUnhandledRejection = (event: PromiseRejectionEvent) => {
      if (event.reason === undefined || event.reason === null) return;
      reportBrowserError(event.reason, { source: 'window.unhandledrejection' });
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setReports([]);
      }
    };

    window.addEventListener(BROWSER_ERROR_EVENT, onReportedError);
    window.addEventListener('error', onWindowError);
    window.addEventListener('unhandledrejection', onUnhandledRejection);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener(BROWSER_ERROR_EVENT, onReportedError);
      window.removeEventListener('error', onWindowError);
      window.removeEventListener('unhandledrejection', onUnhandledRejection);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  if (!isDevEnvironment() || !reports.length) return null;

  return (
    <aside
      role="alert"
      aria-live="polite"
      className="fixed bottom-4 right-4 z-50 flex max-h-[75vh] w-[min(92vw,640px)] flex-col gap-3 overflow-auto rounded-xl border border-red-500/70 bg-zinc-950/95 p-4 text-red-100 shadow-2xl backdrop-blur"
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="font-mono text-sm font-bold tracking-wide text-red-300">
            BROWSER ERROR CAPTURE
          </div>
          <div className="text-xs text-red-200/80">
            {reports.length} error{reports.length === 1 ? '' : 's'} captured.
          </div>
        </div>
        <button
          type="button"
          onClick={() => setReports([])}
          className="rounded-md border border-red-400/50 bg-red-500/15 px-2.5 py-1 text-xs font-medium text-red-100 hover:bg-red-500/25"
        >
          Clear all
        </button>
      </div>
      {reports.map((report) => (
        <BrowserErrorReportView
          key={report.id}
          report={report}
          onDismiss={(id) => setReports((current) => current.filter((entry) => entry.id !== id))}
        />
      ))}
    </aside>
  );
}