import Dexie, { type Table } from 'dexie';
import type { RestSettings } from '@tf/domain';
import type { MemberType } from '@tf/web-common';

export interface CachedDriver {
  driver_id: string; name: string; member_type?: MemberType; plate: string | null; vehicle_class_id: string | null; status: string;
  keys: { kid: string; public_jwk: JsonWebKey; revoked: boolean }[];
}
export interface CachedVehicleClass { id: string; code: string; name_ar: string; reward_points: number; active: boolean; member_type: MemberType }
export interface CachedNationality { id: string; name_ar: string }
/** Cash of one trip for a vehicle + nationality (only active prices are cached). */
export interface CachedRate { id: string; vehicle_class_id: string; nationality_id: string; cash_minor: number; extra_cash_max_minor?: number }
export interface CachedItem { id: string; name_ar: string; category: string; price_points: number | null; price_cash_minor: number | null; active: boolean }
export interface CachedBalance { driver_id: string; points: number; cash_minor: number }
export interface RecentReward { driver_id: string; last_reward_at: string }

export type EventStatus = 'queued' | 'uploading' | 'accepted' | 'flagged';
export interface QueuedEvent {
  client_event_id: string;
  type: 'REWARD' | 'PURCHASE';
  status: EventStatus;
  driver_id: string;
  driver_name: string;
  created_at: number;
  body: Record<string, unknown>; // the SyncEvent sent to the server
  /** local accounting for offline caps */
  points: number;
  cash_minor: number;
  result?: { reason_code?: string; detail?: string };
}

export interface Meta {
  key: string;
  value: unknown;
}

/** Durable offline store (doc 06 §3). Survives app restarts; cleared only on explicit device reset. */
class ScannerDb extends Dexie {
  meta!: Table<Meta, string>;
  drivers!: Table<CachedDriver, string>;
  vehicleClasses!: Table<CachedVehicleClass, string>;
  nationalities!: Table<CachedNationality, string>;
  rates!: Table<CachedRate, string>;
  catalog!: Table<CachedItem, string>;
  balances!: Table<CachedBalance, string>;
  recent!: Table<RecentReward, string>;
  events!: Table<QueuedEvent, string>;
  nonces!: Table<{ key: string; at: number }, string>;
  constructor() {
    super('tf-scanner');
    this.version(1).stores({
      meta: 'key', drivers: 'driver_id', vehicleClasses: 'id', catalog: 'id', balances: 'driver_id', recent: 'driver_id',
      events: 'client_event_id, status, created_at, driver_id', nonces: 'key, at',
    });
    this.version(2).stores({ nationalities: 'id', rates: 'id' }); // the other tables, and any queued events, are kept
  }
}
export const db = new ScannerDb();

export async function getMeta<T>(key: string): Promise<T | undefined> {
  return (await db.meta.get(key))?.value as T | undefined;
}
export async function setMeta(key: string, value: unknown) { await db.meta.put({ key, value }); }

export interface Snapshot {
  settings: RestSettings;
  rules_version: number;
  offline_valid_until: string;
  server_offset_ms: number;
  cursor: string;
  rest_name: string;
  /** The tablet's branch (null before branches, or from an older server). */
  branch_name?: string | null;
  last_sync_at: string;
}
export const getSnapshot = () => getMeta<Snapshot>('snapshot');
