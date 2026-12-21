import { useCallback, useEffect, useRef, useState } from 'react';

/** Minimal data hook: runs fn on mount / deps change, exposes reload. */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | undefined>();
  const [error, setError] = useState<unknown>();
  const [loading, setLoading] = useState(true);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const reload = useCallback(async () => {
    setLoading(true);
    try { setData(await fnRef.current()); setError(undefined); } catch (e) { setError(e); } finally { setLoading(false); }
  }, []);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { void reload(); }, deps);
  return { data, error, loading, reload, setData };
}

export function useOnline() {
  const [online, setOnline] = useState(navigator.onLine);
  useEffect(() => {
    const on = () => setOnline(true), off = () => setOnline(false);
    window.addEventListener('online', on); window.addEventListener('offline', off);
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off); };
  }, []);
  return online;
}

export function useInterval(fn: () => void, ms: number | null) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    if (ms === null) return;
    const t = setInterval(() => ref.current(), ms);
    return () => clearInterval(t);
  }, [ms]);
}

/**
 * Keeps the screen on while the page is shown (where the browser supports it). The browser drops the lock whenever the
 * page is hidden, so it is asked for again each time the page comes back.
 */
export function useWakeLock(enabled = true) {
  useEffect(() => {
    const wl = (navigator as any).wakeLock;
    if (!enabled || !wl) return;
    let lock: any = null;
    let stopped = false;
    const take = () => {
      if (stopped || document.visibilityState !== 'visible' || (lock && !lock.released)) return;
      wl.request('screen').then((l: any) => { if (stopped) void l.release(); else lock = l; }).catch(() => undefined);
    };
    take();
    document.addEventListener('visibilitychange', take);
    return () => { stopped = true; document.removeEventListener('visibilitychange', take); void lock?.release?.().catch?.(() => undefined); };
  }, [enabled]);
}

/** Whether the screen can be kept on in this browser. */
export const wakeLockSupported = () => typeof navigator !== 'undefined' && 'wakeLock' in navigator;

/**
 * Asks the browser not to delete this app's saved data when the device runs low on space. Without it, work saved
 * offline could be lost before it is uploaded. Returns true when the data is protected, null when the browser cannot tell.
 */
export async function persistStorage(): Promise<boolean | null> {
  const s = typeof navigator !== 'undefined' ? navigator.storage : undefined;
  if (!s?.persist) return null;
  try { return (await s.persisted()) || (await s.persist()); } catch { return null; }
}

/** What the browser says about this app's saved data: protected or not, and the space used and left. */
export async function storageState(): Promise<{ persisted: boolean | null; usage: number | null; quota: number | null }> {
  const s = typeof navigator !== 'undefined' ? navigator.storage : undefined;
  const persisted = s?.persisted ? await s.persisted().catch(() => null) : null;
  const est = s?.estimate ? await s.estimate().catch(() => null) : null;
  return { persisted, usage: est?.usage ?? null, quota: est?.quota ?? null };
}
