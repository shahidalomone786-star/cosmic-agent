import {
  Component,
  type ComponentType,
  type ErrorInfo,
  type ReactNode,
} from 'react';
import { reportBrowserError } from './browser-error-overlay';

export interface ErrorFallbackProps {
  error: Error;
  resetError: () => void;
  componentStack?: string;
}

interface ErrorBoundaryProps {
  children: ReactNode;
  FallbackComponent?: ComponentType<ErrorFallbackProps>;
  /** Changing this clears a caught error. Pass the route to recover on navigation. */
  resetKey?: unknown;
}

interface ErrorBoundaryState {
  error: Error | null;
  componentStack?: string;
}

function toError(value: unknown): Error {
  if (value instanceof Error) {
    return value;
  }
  if (typeof value === 'string') {
    return new Error(value);
  }
  try {
    return new Error(JSON.stringify(value) ?? String(value));
  } catch {
    return new Error(String(value));
  }
}

function DefaultFallback({ resetError }: ErrorFallbackProps) {
  return (
    <main className="app-error-page" role="alert" aria-labelledby="app-error-title">
      <section className="app-error-card">
        <div className="app-error-brand"><span className="brand-mark" aria-hidden="true">P</span><span><strong>Pix</strong><small>Cosmic Agent</small></span></div>
        <div className="app-error-icon" aria-hidden="true">!</div>
        <h1 id="app-error-title">This screen didn’t load</h1>
        <p>Something interrupted this page. Try again, or reload Pix if the problem continues.</p>
        <div className="app-error-actions">
          <button type="button" className="app-error-primary" onClick={resetError}>Try again</button>
          <button
            type="button"
            className="app-error-secondary"
            onClick={() => {
              if (typeof window !== 'undefined') window.location.reload();
            }}
          >
            Reload Pix
          </button>
        </div>
      </section>
    </main>
  );
}

export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { error: toError(error) };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    const normalizedError = toError(error);
    const componentStack = info.componentStack ?? undefined;
    reportBrowserError(normalizedError, { source: 'React ErrorBoundary', componentStack });
    if (this.props.FallbackComponent && componentStack !== undefined) {
      this.setState({ componentStack });
    }
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (
      this.state.error !== null &&
      prevProps.resetKey !== this.props.resetKey
    ) {
      this.resetError();
    }
  }

  resetError = (): void => {
    this.setState({ error: null, componentStack: undefined });
  };

  render(): ReactNode {
    const { error } = this.state;
    if (error === null) {
      return this.props.children;
    }
    const Fallback = this.props.FallbackComponent ?? DefaultFallback;
    return <Fallback error={error} resetError={this.resetError} componentStack={this.state.componentStack} />;
  }
}
