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
      });
    } catch {
      throw new ApiError('NETWORK', 0, { detail: 'Network error' });
    }
  }

  async function refresh(): Promise<boolean> {
    if (!tokens) return false;
    refreshing ??= (async () => {
      try {
        const r = await fetch(base + '/v1/auth/refresh', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refresh_token: tokens!.refresh_token }),
        });
        if (!r.ok) { if (r.status === 401) { setTokens(null); opts.onLogout?.(); } return false; }
        setTokens(await r.json());
        return true;
      } catch { return false; } finally { setTimeout(() => { refreshing = null; }, 0); }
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

  return {
    get: <T = any>(p: string) => request<T>('GET', p),
    post: <T = any>(p: string, b: unknown = {}, h?: Record<string, string>) => request<T>('POST', p, b, h),
    put: <T = any>(p: string, b: unknown = {}) => request<T>('PUT', p, b),
    patch: <T = any>(p: string, b: unknown = {}) => request<T>('PATCH', p, b),
    /** Uploads a file to a signed URL (PUT, raw body). */
    async upload(url: string, file: Blob) {
      const r = await fetch(url, { method: 'PUT', body: file, headers: { 'Content-Type': file.type || 'application/octet-stream' } });
      if (!r.ok) throw new ApiError('UPLOAD_FAILED', r.status, await r.json().catch(() => ({})));
    },
    get tokens() { return tokens; },
    setTokens,
    async logout() {
      if (tokens) await fetch(base + '/v1/auth/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refresh_token: tokens.refresh_token }) }).catch(() => undefined);
      setTokens(null);
    },
    subscribe(l: () => void) { listeners.add(l); return () => listeners.delete(l); },
  };
}
