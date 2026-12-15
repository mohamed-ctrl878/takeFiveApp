import { useEffect, useRef, useSyncExternalStore } from 'react';
import { io, type Socket } from 'socket.io-client';

/** What the live connection needs from the app's API client. */
export interface LiveSession {
  readonly tokens: { access_token: string } | null;
  subscribe(l: () => void): () => void;
  /** Gets a new access token; false when the session is over. */
  refresh(): Promise<boolean>;
}

type Handler = (event: string, data: any) => void;

/**
 * One socket per app, shared by every screen. It opens when the first screen listens and a session exists,
 * closes on logout, presents the current token on every reconnect, and renews an expired token itself.
 * Two kinds of messages arrive: named events with data (wallet.updated, order.paid, …) and
 * `live` `{ topic, id }` meaning "this changed, reload it".
 */
export function createLive(session: LiveSession) {
  let socket: Socket | null = null;
  let users = 0;
  let connected = false;
  let failures = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const handlers = new Set<Handler>();
  const statusListeners = new Set<() => void>();
  const reconnectListeners = new Set<() => void>();
  const setConnected = (v: boolean) => { if (v !== connected) { connected = v; statusListeners.forEach((l) => l()); } };

  const close = () => {
    clearTimeout(retry);
    socket?.removeAllListeners(); socket?.disconnect(); socket = null;
    setConnected(false);
  };
  const open = () => {
    if (socket || !session.tokens || users === 0) return;
    const s = io({
      path: '/v1/realtime', transports: ['websocket', 'polling'],
      auth: (cb) => cb({ token: session.tokens?.access_token }),
    });
    socket = s;
    let everConnected = false;
    s.onAny((event, data) => handlers.forEach((h) => h(event, data)));
    s.on('connect', () => {
      failures = 0;
      setConnected(true);
      // Catch up on whatever changed while the connection was down.
      if (everConnected) reconnectListeners.forEach((l) => l());
      everConnected = true;
    });
    s.on('disconnect', () => setConnected(false));
    s.on('connect_error', (err) => {
      setConnected(false);
      if (err.message !== 'UNAUTHENTICATED') return; // network trouble: socket.io keeps retrying by itself
      // The server refused the token (expired, or the account changed): renew it, then try again, slower each time.
      failures++;
      clearTimeout(retry);
      retry = setTimeout(async () => {
        if (socket !== s) return;
        if (await session.refresh().catch(() => false)) s.connect();
        else close();
      }, Math.min(30_000, 500 * 2 ** Math.min(failures, 6)));
    });
  };

  session.subscribe(() => { if (!session.tokens) close(); else open(); });
  if (typeof document !== 'undefined') {
    // A phone wakes up: reconnect at once instead of waiting for the next retry.
    document.addEventListener('visibilitychange', () => { if (!document.hidden && socket && !socket.connected) socket.connect(); });
  }

  return {
    /** Starts listening; returns the function that stops. The socket stays open while anyone listens. */
    listen(h: Handler) {
      handlers.add(h); users++; open();
      return () => { handlers.delete(h); users--; if (users === 0) close(); };
    },
    onReconnect(l: () => void) { reconnectListeners.add(l); return () => { reconnectListeners.delete(l); }; },
    get connected() { return connected; },
    subscribeStatus(l: () => void) { statusListeners.add(l); return () => { statusListeners.delete(l); }; },
    /** Reconnect with fresh rooms, e.g. after the cashier's station changed. */
    restart() { close(); open(); },
  };
}
export type Live = ReturnType<typeof createLive>;

/** Named events with data, e.g. `{ 'wallet.updated': (d) => … }`. Pass enabled=false to stop listening. */
export function useRealtime(live: Live, handlers: Record<string, (data: any) => void>, enabled = true) {
  const ref = useRef(handlers);
  ref.current = handlers;
  useEffect(() => {
    if (!enabled) return;
    return live.listen((event, data) => ref.current[event]?.(data));
  }, [live, enabled]);
}

/**
 * Calls `reload` when one of `topics` changes on the server, after the connection comes back, and when the
 * app is shown again. Bursts of changes (one sale touches several rows) become one reload.
 */
export function useLive(live: Live, topics: string[], reload: () => unknown, opts: { enabled?: boolean; delay?: number } = {}) {
  const { enabled = true, delay = 300 } = opts;
  const ref = useRef(reload);
  ref.current = reload;
  const key = topics.join(',');
  useEffect(() => {
    if (!enabled) return;
    const wanted = new Set(key.split(','));
    let t: ReturnType<typeof setTimeout> | undefined;
    const soon = () => { clearTimeout(t); t = setTimeout(() => void ref.current(), delay); };
    const stop = live.listen((event, data) => { if (event === 'live' && wanted.has(data?.topic)) soon(); });
    const stopRe = live.onReconnect(soon);
    const onShow = () => { if (!document.hidden) soon(); };
    document.addEventListener('visibilitychange', onShow);
    return () => { clearTimeout(t); stop(); stopRe(); document.removeEventListener('visibilitychange', onShow); };
  }, [live, key, enabled, delay]);
}

/** true while the live connection is up. */
export function useLiveStatus(live: Live) {
  return useSyncExternalStore(live.subscribeStatus, () => live.connected);
}
