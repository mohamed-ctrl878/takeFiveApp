import { ApiError } from '@tf/web-common';
import { db, getMeta, getSnapshot, setMeta, type Snapshot } from './db';
import { api, staff, type StaffUser } from './session';

const listeners = new Set<() => void>();
export const onSyncChange = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
const notify = () => listeners.forEach((l) => l());

/** Corrected "now" using the offset learned at the last bootstrap (doc 06 §9). */
let offsetMs = 0;
export const now = () => Date.now() + offsetMs;
export async function loadOffset() { offsetMs = (await getSnapshot())?.server_offset_ms ?? 0; }

/** GET /v1/sync/bootstrap (delta by cursor) and merge into IndexedDB. */
export async function bootstrap(full = false) {
  const snap = await getSnapshot();
  const t0 = Date.now();
  const b = await api.get<any>(`/v1/sync/bootstrap${!full && snap?.cursor ? `?cursor=${encodeURIComponent(snap.cursor)}` : ''}`);
  const t1 = Date.now();
  offsetMs = Date.parse(b.server_time) - (t0 + t1) / 2;
  await db.transaction('rw', [db.meta, db.drivers, db.vehicleClasses, db.nationalities, db.rates, db.catalog, db.balances, db.recent], async () => {
    if (b.full) await db.drivers.clear();
    await db.drivers.bulkPut(b.drivers);
    await db.vehicleClasses.clear(); await db.vehicleClasses.bulkPut(b.vehicle_classes);
    await db.nationalities.clear(); await db.nationalities.bulkPut(b.nationalities);
    await db.rates.clear(); await db.rates.bulkPut(b.vehicle_rates);
    await db.catalog.clear(); await db.catalog.bulkPut(b.catalog);
    await db.balances.clear(); await db.balances.bulkPut(b.balances);
    await db.recent.clear(); await db.recent.bulkPut(b.recent_rewards);
    const s: Snapshot = {
      settings: b.settings, rules_version: b.rules_version, offline_valid_until: b.offline_valid_until,
      server_offset_ms: offsetMs, cursor: b.cursor, rest_name: b.rest.name, branch_name: b.rest.branch?.name ?? null, last_sync_at: b.server_time,
    };
    await setMeta('snapshot', s);
  });
  notify();
  followStaff(b.me);
}

/** Set by followStaff before the reload, read once by the app to say what changed. */
export const STATION_CHANGED = 'tf.scanner.stationChanged';

/**
 * The administration renamed this person or moved them to another counter. The server already applies the new station;
 * the app takes it over. A new station reloads the app so its screens and live rooms are the new counter's.
 */
function followStaff(me?: StaffUser) {
  const cur = staff.get();
  if (!me || !cur || cur.id !== me.id) return;
  const moved = (cur.station ?? 'gate') !== me.station;
  if (!moved && cur.name === me.name) return;
  staff.set({ ...cur, name: me.name, station: me.station });
  if (moved) {
    sessionStorage.setItem(STATION_CHANGED, me.station ?? 'gate');
    location.replace('/');
  }
}

let running: Promise<SyncSummary | null> | null = null;
export interface SyncSummary { accepted: number; flagged: number; retry: number; at: number }

/** Uploads queued events in batches of 200, then refreshes the cache. Never runs twice at once. */
export function syncNow(): Promise<SyncSummary | null> {
  running ??= (async () => {
    try {
      const summary: SyncSummary = { accepted: 0, flagged: 0, retry: 0, at: Date.now() };
      for (;;) {
        const batch = await db.events.where('status').anyOf('queued', 'uploading').sortBy('created_at');
        if (!batch.length) break;
        const chunk = batch.slice(0, 200);
        await db.events.bulkUpdate(chunk.map((e) => ({ key: e.client_event_id, changes: { status: 'uploading' as const } })));
        notify();
        let res: any;
        try {
          res = await api.post('/v1/sync/events', { events: chunk.map((e) => e.body) });
        } catch (e) {
          await db.events.bulkUpdate(chunk.map((x) => ({ key: x.client_event_id, changes: { status: 'queued' as const } })));
          notify();
          throw e;
        }
        let progressed = false;
        for (const r of res.results as any[]) {
          if (r.status === 'retry') { summary.retry++; await db.events.update(r.client_event_id, { status: 'queued' }); continue; }
          progressed = true;
          summary[r.status as 'accepted' | 'flagged']++;
          await db.events.update(r.client_event_id, { status: r.status, result: { reason_code: r.reason_code, detail: r.detail } });
        }
        notify();
        if (!progressed) break; // only retryable failures: try again later
      }
      // Keep finished events for 3 days for the activity screen.
      await db.events.where('created_at').below(Date.now() - 3 * 86400_000).and((e) => e.status === 'accepted' || e.status === 'flagged').delete();
      await db.nonces.where('at').below(Date.now() - 48 * 3600_000).delete();
      await bootstrap();
      if (summary.accepted + summary.flagged + summary.retry > 0) await setMeta('lastSummary', summary);
      notify();
      return summary;
    } catch (e) {
      if (e instanceof ApiError && !e.isNetwork) throw e;
      return null;
    } finally {
      running = null;
    }
  })();
  return running;
}

export const lastSummary = () => getMeta<SyncSummary>('lastSummary');
export const pendingCount = () => db.events.where('status').anyOf('queued', 'uploading').count();
