import { createLive } from './live.js';

/** Problem+json error from the API, or a network failure (code NETWORK). */
export class ApiError extends Error {
  constructor(public readonly code: string, public readonly status: number, public readonly body: Record<string, any> = {}) {
    super(body.detail ?? code);
  }
  get isNetwork() { return this.code === 'NETWORK'; }
}

export interface Tokens { access_token: string; refresh_token: string }

export interface ApiOptions {
  /** localStorage key for this app's tokens */
  storageKey: string;
  base?: string;
  onLogout?: () => void;
  /**
   * Gives up on a request after this many milliseconds and reports it as no connection, so a weak signal that
   * neither answers nor fails moves the work to the offline path instead of leaving the screen waiting.
   * Reads (GET) are left alone: they run in the background and a large refresh may need longer.
   */
  timeoutMs?: number;
}

export type Api = ReturnType<typeof createApi>;

/** Small fetch client: bearer auth, rotating refresh on 401, problem+json errors. */
export function createApi(opts: ApiOptions) {
  const base = opts.base ?? '';
  let tokens: Tokens | null = JSON.parse(localStorage.getItem(opts.storageKey) ?? 'null');
  let refreshing: Promise<boolean> | null = null;
  const listeners = new Set<() => void>();

  const setTokens = (t: Tokens | null) => {
    tokens = t;
    if (t) localStorage.setItem(opts.storageKey, JSON.stringify(t));
    else localStorage.removeItem(opts.storageKey);
    listeners.forEach((l) => l());
  };
  const stored = (): Tokens | null => { try { return JSON.parse(localStorage.getItem(opts.storageKey) ?? 'null'); } catch { return null; } };

  // Keep every open tab on the same session: a refresh or logout in one tab is adopted by the others,
  // so no tab is left holding an already-rotated refresh token.
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', (e) => {
      if (e.key !== opts.storageKey) return;
      tokens = stored();
      listeners.forEach((l) => l());
    });
  }

  async function raw(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    try {
      return await fetch(base + path, {
        method,
        headers: {
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(tokens ? { Authorization: `Bearer ${tokens.access_token}` } : {}),
          ...headers,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: opts.timeoutMs && method !== 'GET' ? AbortSignal.timeout(opts.timeoutMs) : undefined,
      });
    } catch {
      throw new ApiError('NETWORK', 0, { detail: 'Network error' });
    }
  }

  async function doRefresh(failedAccess: string | undefined): Promise<boolean> {
    // Another tab may already have rotated the tokens while we waited.
    const latest = stored();
    if (!latest) { tokens = null; listeners.forEach((l) => l()); return false; }
    if (latest.access_token !== failedAccess) { tokens = latest; return true; }
    let r: Response;
    try {
      r = await fetch(base + '/v1/auth/refresh', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_token: latest.refresh_token }),
      });
    } catch { return false; } // offline or server restarting: keep the session, try again later
    if (r.ok) { setTokens(await r.json()); return true; }
    if (r.status === 401) {
      // Only end the session if no other tab replaced the token in the meantime.
      const now = stored();
      if (now && now.refresh_token !== latest.refresh_token) { tokens = now; return true; }
      setTokens(null); opts.onLogout?.();
    }
    return false;
  }

  async function refresh(): Promise<boolean> {
    if (!tokens) return false;
    const failedAccess = tokens.access_token;
    refreshing ??= (async () => {
      try {
        const locks = (typeof navigator !== 'undefined' ? (navigator as any).locks : undefined);
        // One refresh at a time across all tabs of this app.
        return locks ? await locks.request(`${opts.storageKey}:refresh`, () => doRefresh(failedAccess)) : await doRefresh(failedAccess);
      } finally { setTimeout(() => { refreshing = null; }, 0); }
    })();
    return refreshing;
  }

  async function request<T = any>(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<T> {
    let res = await raw(method, path, body, headers);
    if (res.status === 401 && tokens && !path.startsWith('/v1/auth/')) {
      if (await refresh()) res = await raw(method, path, body, headers);
    }
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    const data = text ? JSON.parse(text) : {};
    if (!res.ok) throw new ApiError(data.code ?? `HTTP_${res.status}`, res.status, data);
    return data as T;
  }

  const client = {
    get: <T = any>(p: string) => request<T>('GET', p),
    post: <T = any>(p: string, b: unknown = {}, h?: Record<string, string>) => request<T>('POST', p, b, h),
    put: <T = any>(p: string, b: unknown = {}) => request<T>('PUT', p, b),
    patch: <T = any>(p: string, b: unknown = {}) => request<T>('PATCH', p, b),
    /** Uploads a file to a signed URL (PUT, raw body). */
    async upload(url: string, file: Blob) {
      const r = await fetch(url, { method: 'PUT', body: file, headers: { 'Content-Type': file.type || 'application/octet-stream' } });
      if (!r.ok) {
        const data = await r.json().catch(() => ({}));
        const known = ['FILE_TOO_LARGE', 'UNSUPPORTED_MEDIA'].includes(data.code) ? data.code : null;
        throw new ApiError(known ?? (r.status === 413 ? 'FILE_TOO_LARGE' : 'UPLOAD_FAILED'), r.status, data);
      }
    },
    get tokens() { return tokens; },
    setTokens,
    async logout() {
      if (tokens) await fetch(base + '/v1/auth/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refresh_token: tokens.refresh_token }) }).catch(() => undefined);
      setTokens(null);
    },
    subscribe(l: () => void) { listeners.add(l); return () => { listeners.delete(l); }; },
    /** Gets a new access token now (e.g. when the live connection was refused); false when the session is over. */
    refresh,
  };
  /** The app's one live connection (socket), shared by all screens. */
  return Object.assign(client, { live: createLive(client) });
}
