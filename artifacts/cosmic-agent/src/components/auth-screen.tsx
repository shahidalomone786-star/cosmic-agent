import { type FormEvent, type PointerEvent, type ReactNode, useCallback, useId, useRef, useState } from 'react';
import { AlertCircle, ArrowRight, Eye, EyeOff, LockKeyhole, Mail, ShieldCheck } from 'lucide-react';
import { AnimatedIcon } from '@/icons';

export const AUTH_BACKGROUND_IMAGE_SRC = '/assets/aistudio/de34e2ebe77d5f89e25e1e1d2def80f0_f49f313c.jpg';

export type AuthThemeMode = 'dark' | 'light';

export interface AuthSessionUser {
  id: string;
  email: string;
}

export function AuthBackdrop() {
  return (
    <div className="auth-backdrop" aria-hidden="true">
      <img
        src={AUTH_BACKGROUND_IMAGE_SRC}
        alt=""
        decoding="sync"
        loading="eager"
        fetchPriority="high"
        referrerPolicy="no-referrer"
        className="auth-backdrop-image"
      />
    </div>
  );
}

interface AuthScreenProps {
  onAuthenticated: (user: AuthSessionUser) => void;
  theme: AuthThemeMode;
  onToggleTheme: () => void;
  onSubmitAuth: (mode: 'login' | 'register', email: string, password: string) => Promise<AuthSessionUser>;
  formatError: (cause: unknown) => string;
  brand: ReactNode;
  themeToggle: ReactNode;
}

export function AuthScreen({
  onAuthenticated,
  onSubmitAuth,
  formatError,
  brand,
  themeToggle,
}: AuthScreenProps) {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const cardRef = useRef<HTMLElement | null>(null);
  const glassRef = useRef<HTMLDivElement | null>(null);
  const emailInputId = useId();
  const passwordInputId = useId();

  const handleModeChange = (nextMode: 'login' | 'register') => {
    if (nextMode === mode || busy) return;
    setMode(nextMode);
    setError('');
  };

  const handlePointerMove = useCallback((event: PointerEvent<HTMLElement>) => {
    const card = cardRef.current;
    const glass = glassRef.current;
    if (!card || !glass) return;
    const rect = card.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = ((event.clientX - rect.left) / rect.width) * 100;
    const y = ((event.clientY - rect.top) / rect.height) * 100;
    glass.style.setProperty('--glass-mx', `${x.toFixed(1)}%`);
    glass.style.setProperty('--glass-my', `${y.toFixed(1)}%`);
  }, []);

  const handlePointerLeave = useCallback(() => {
    const glass = glassRef.current;
    if (!glass) return;
    glass.style.setProperty('--glass-mx', '26%');
    glass.style.setProperty('--glass-my', '12%');
  }, []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError('');
    setBusy(true);
    try {
      const user = await onSubmitAuth(mode, email.trim(), password);
      onAuthenticated(user);
    } catch (cause) {
      setError(formatError(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="auth-shell">
      <AuthBackdrop />

      <header className="auth-topbar">
        <div className="auth-topbar-actions">
          {themeToggle}
        </div>
      </header>

      <div className="auth-stage">
        <section
          ref={cardRef}
          className="auth-card auth-liquid-glass"
          onPointerMove={handlePointerMove}
          onPointerLeave={handlePointerLeave}
          aria-label={mode === 'login' ? 'Sign in to Pix' : 'Create a Pix workspace account'}
        >
          {/* Strictly clipped, non-nested Liquid Glass optical surface */}
          <div ref={glassRef} className="auth-glass-surface" aria-hidden="true">
            <div className="auth-glass-bevel" />
            <div className="auth-glass-meniscus" />
            <div className="auth-glass-specular" />
          </div>

          <div className="auth-card-inner">
            <div className="auth-card-header">
              <div className="auth-brand">{brand}</div>
              <div className="auth-mode-tabs" role="tablist" aria-label="Authentication mode">
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'login'}
                  className={`auth-mode-tab ${mode === 'login' ? 'is-active' : ''}`}
                  onClick={() => handleModeChange('login')}
                >
                  Sign in
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'register'}
                  className={`auth-mode-tab ${mode === 'register' ? 'is-active' : ''}`}
                  onClick={() => handleModeChange('register')}
                >
                  Register
                </button>
              </div>
            </div>

            <div className="auth-heading">
              <p className="auth-kicker">Private coding workspace</p>
              <h1>{mode === 'login' ? 'Welcome back' : 'Create your workspace'}</h1>
              <p className="auth-subtitle">
                {mode === 'login'
                  ? 'Sign in to continue your private, reviewable coding sessions.'
                  : 'Create an account to keep your sessions, repositories, and keys private.'}
              </p>
            </div>

            <form className="auth-form" onSubmit={submit} noValidate={false}>
              <div className="auth-field">
                <div className="auth-field-head">
                  <label htmlFor={emailInputId}>Email address</label>
                </div>
                <div className="auth-input-shell">
                  <Mail className="auth-input-icon" size={16} aria-hidden="true" />
                  <input
                    id={emailInputId}
                    type="email"
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
                    placeholder="you@company.com"
                    autoComplete="email"
                    disabled={busy}
                    required
                  />
                </div>
              </div>

              <div className="auth-field">
                <div className="auth-field-head">
                  <label htmlFor={passwordInputId}>Password</label>
                  {mode === 'register' && (
                    <span className="auth-field-hint">Min. 8 characters</span>
                  )}
                </div>
                <div className="auth-input-shell">
                  <LockKeyhole className="auth-input-icon" size={16} aria-hidden="true" />
                  <input
                    id={passwordInputId}
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    placeholder={mode === 'login' ? 'Enter your password' : 'Create a strong password'}
                    autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                    minLength={8}
                    disabled={busy}
                    required
                  />
                  <button
                    type="button"
                    className="auth-password-toggle"
                    onClick={() => setShowPassword((prev) => !prev)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    aria-pressed={showPassword}
                    disabled={busy}
                  >
                    {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                  </button>
                </div>
              </div>

              {error && (
                <div className="auth-error" role="alert" aria-live="polite">
                  <AlertCircle size={15} className="auth-error-icon" aria-hidden="true" />
                  <span>{error}</span>
                </div>
              )}

              <button
                type="submit"
                className="auth-submit"
                disabled={busy}
                aria-busy={busy}
              >
                {busy ? (
                  <>
                    <AnimatedIcon name="states.running" state="running" mode="loop" size={16} />
                    <span>{mode === 'login' ? 'Signing in…' : 'Creating account…'}</span>
                  </>
                ) : (
                  <>
                    <span>{mode === 'login' ? 'Sign in' : 'Create workspace'}</span>
                    <ArrowRight size={16} className="auth-submit-arrow" aria-hidden="true" />
                  </>
                )}
              </button>
            </form>

            <div className="auth-footer">
              <button
                type="button"
                className="auth-switch"
                onClick={() => handleModeChange(mode === 'login' ? 'register' : 'login')}
              >
                {mode === 'login'
                  ? 'Need an account? Register'
                  : 'Already have an account? Sign in'}
              </button>
              <div className="auth-trust-note">
                <ShieldCheck size={13} aria-hidden="true" />
                <span>Private session · Isolated repository workspace</span>
              </div>
            </div>
          </div>
        </section>
      </div>
    </main>
  );
}
