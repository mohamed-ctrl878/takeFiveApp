/**
 * `pnpm phone` installs a service worker that keeps serving its cached build on the same localhost ports.
 * The dev server has no service worker, so the browser's update check would get index.html, fail, and show the old
 * build forever. In dev only, answer /sw.js with a worker that drops the cached files, unregisters itself and
 * reloads open pages. localStorage and IndexedDB (login, phone key, device link, offline queue) are untouched.
 */
const CLEAR_SW = `
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) await caches.delete(k);
  await self.registration.unregister();
  for (const c of await self.clients.matchAll({ type: 'window' })) c.navigate(c.url).catch(() => undefined);
})()));
`;

interface Req { url?: string }
interface Res { setHeader(name: string, value: string): unknown; end(body: string): unknown }
interface DevServer { middlewares: { use(fn: (req: Req, res: Res, next: () => void) => void): unknown } }

export function devClearSw() {
  return {
    name: 'tf-dev-clear-sw',
    apply: 'serve' as const,
    configureServer(server: DevServer) { // dev server only; `vite preview` uses configurePreviewServer
      server.middlewares.use((req, res, next) => {
        if (req.url?.split('?')[0] !== '/sw.js') return next();
        res.setHeader('Content-Type', 'text/javascript');
        res.setHeader('Cache-Control', 'no-store');
        res.end(CLEAR_SW);
      });
    },
  };
}
