import type { ApiError, AuthResult } from '@sangamark/shared';

export class ApiFailure extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

let accessToken: string | null = null;
let accessTokenExpiresAt = 0;
let onSignedOut: (() => void) | null = null;
let refreshing: Promise<AuthResult | null> | null = null;

function readExpiry(token: string | null): number {
  if (!token) return 0;
  try {
    const payload = JSON.parse(atob(token.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/')));
    return typeof payload.exp === 'number' ? payload.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

export const setAccessToken = (token: string | null) => {
  accessToken = token;
  accessTokenExpiresAt = readExpiry(token);
};

/** A token with at least a minute left, refreshing it first if needed. */
export async function getAccessToken(): Promise<string> {
  if (!accessToken || accessTokenExpiresAt - Date.now() < 60_000) await refreshSession();
  return accessToken ?? '';
}
export const setSignedOutHandler = (fn: () => void) => {
  onSignedOut = fn;
};

/** Trades the refresh cookie for a new access token. Concurrent callers share one request. */
export function refreshSession(): Promise<AuthResult | null> {
  refreshing ??= (async () => {
    try {
      const res = await fetch('/api/auth/refresh', { method: 'POST', credentials: 'same-origin' });
      if (res.status !== 200) return null;
      const body = (await res.json()) as AuthResult;
      setAccessToken(body.accessToken);
      return body;
    } catch {
      return null;
    } finally {
      queueMicrotask(() => {
        refreshing = null;
      });
    }
  })();
  return refreshing;
}

interface Options {
  method?: string;
  body?: unknown;
  keepalive?: boolean;
  /** Return the raw text instead of parsing JSON. */
  text?: boolean;
}

export async function api<T>(path: string, opts: Options = {}, retried = false): Promise<T> {
  const headers: Record<string, string> = {};
  if (accessToken) headers.authorization = `Bearer ${accessToken}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';

  let res: Response;
  try {
    res = await fetch(path, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      credentials: 'same-origin',
      keepalive: opts.keepalive,
    });
  } catch {
    throw new ApiFailure(0, 'offline', 'Cannot reach the server. Check your connection.');
  }

  if (res.status === 401 && !retried && !path.startsWith('/api/auth/')) {
    const refreshed = await refreshSession();
    if (refreshed) return api<T>(path, opts, true);
    onSignedOut?.();
  }

  if (!res.ok) {
    let err: ApiError | null = null;
    try {
      err = (await res.json()) as ApiError;
    } catch {
      /* not JSON */
    }
    throw new ApiFailure(res.status, err?.error ?? 'error', err?.message ?? `Request failed (${res.status})`);
  }
  if (opts.text) return (await res.text()) as T;
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export const errorMessage = (err: unknown) =>
  err instanceof ApiFailure ? err.message : err instanceof Error ? err.message : 'Something went wrong';
