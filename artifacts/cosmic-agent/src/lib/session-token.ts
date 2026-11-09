import { setAuthTokenGetter } from '@workspace/api-client-react';

const SESSION_STORAGE_KEY = 'cosmic_session_token';
let inMemorySessionToken: string | null = null;

export function getStoredSessionToken(): string | null {
  if (inMemorySessionToken) return inMemorySessionToken;
  if (typeof window === 'undefined') return null;
  try {
    const val = window.localStorage.getItem(SESSION_STORAGE_KEY);
    if (val) {
      inMemorySessionToken = val;
      return val;
    }
  } catch {
    // Ignore storage access errors in strict iframe contexts
  }
  return null;
}

export function setStoredSessionToken(token: string | null): void {
  inMemorySessionToken = token;
  if (typeof window === 'undefined') return;
  try {
    if (token) {
      window.localStorage.setItem(SESSION_STORAGE_KEY, token);
    } else {
      window.localStorage.removeItem(SESSION_STORAGE_KEY);
    }
  } catch {
    // Ignore storage access errors in strict iframe contexts
  }
}

setAuthTokenGetter(() => getStoredSessionToken());

export function withSessionInit(options?: RequestInit): RequestInit {
  const headers = new Headers(options?.headers);
  const token = getStoredSessionToken();
  if (token && !headers.has('x-cosmic-session')) {
    headers.set('x-cosmic-session', token);
  }
  return {
    credentials: 'include',
    ...options,
    headers,
  };
}

export function captureSessionFromResponse(
  url: string,
  response: Response,
  parsedBody?: unknown,
): void {
  const headerToken = response.headers.get('x-cosmic-session');
  if (headerToken) {
    setStoredSessionToken(headerToken);
    return;
  }
  if (
    parsedBody &&
    typeof parsedBody === 'object' &&
    'sessionToken' in parsedBody &&
    typeof (parsedBody as { sessionToken?: unknown }).sessionToken === 'string'
  ) {
    const bodyToken = (parsedBody as { sessionToken: string }).sessionToken;
    if (bodyToken) {
      setStoredSessionToken(bodyToken);
      return;
    }
  }
  if (url.includes('/api/auth/logout') && response.ok) {
    setStoredSessionToken(null);
  } else if (url.includes('/api/auth/me') && response.status === 401) {
    setStoredSessionToken(null);
  }
}
