import { computeReward, priceOrder, type Asset, type CatalogItemPrice, type RewardOutcome } from '@tf/domain';
import { parseQr, verifyQr } from '@tf/qr-protocol';
import { ApiError, uuidv7, type MemberType } from '@tf/web-common';
import { db, getSnapshot, type CachedDriver } from './db';
import { api, device, staff } from './session';
import { now, syncNow } from './sync';

export interface DriverCard {
  driver_id: string; name: string; member_type: MemberType; plate: string | null;
  vehicle_class: { id: string; name_ar: string; reward_points: number; reward_cash_minor: number };
  cooldown: { active: boolean; next_eligible_at: string | null };
  balance: { points: number; cash_minor: number };
  /** true when built from the local cache (balances are "last known") */
  offline: boolean;
  qr: string;
}

/** Error raised by local (offline) checks; `code` maps to Arabic text like API errors. */
export class LocalError extends Error {
  constructor(public readonly code: string, message?: string) { super(message ?? code); }
}

const isNetwork = (e: unknown) => e instanceof ApiError && e.isNetwork;

/** Fails closed when the device has been offline longer than allowed (doc 06 §8). */
async function offlineSnapshot() {
  const s = await getSnapshot();
  if (!s) throw new LocalError('NOT_FOUND', 'No offline data yet: connect to the internet once');
  if (Date.parse(s.offline_valid_until) < now()) throw new LocalError('OFFLINE_EXPIRED');
  return s;
}

async function lookup(id: string) {
  const d = await db.drivers.get(id);
  if (!d) return undefined;
  return { memberId: d.driver_id, status: d.status, keys: d.keys.map((k) => ({ kid: k.kid, publicJwk: k.public_jwk, revoked: k.revoked })) };
}

/** Local QR verification with the shared protocol package (doc 05 §4.3 steps 1–6). */
async function verifyLocal(qr: string, consume?: { purpose: 'REWARD' | 'PURCHASE' }) {
  const s = await offlineSnapshot();
  const p = await verifyQr(qr, { nowSec: now() / 1000, windowSec: s.settings.qrWindowSec, lookupDriver: lookup });
  if (consume) {
    const key = `${p.mid}:${p.n}:${consume.purpose}`;
    if (await db.nonces.get(key)) throw new LocalError('QR_REPLAYED');
    await db.nonces.put({ key, at: Date.now() });
  }
  return { payload: p, snapshot: s };
}

async function localLastReward(driverId: string): Promise<number | null> {
  const r = await db.recent.get(driverId);
  const queued = await db.events.where('driver_id').equals(driverId)
    .filter((e) => e.type === 'REWARD' && e.points + e.cash_minor > 0 && e.status !== 'flagged').toArray();
  const times = [...(r ? [Date.parse(r.last_reward_at)] : []), ...queued.map((e) => Date.parse(String(e.body.occurred_at)))];
  return times.length ? Math.max(...times) : null;
}

async function localBalance(driverId: string) {
  const b = (await db.balances.get(driverId)) ?? { points: 0, cash_minor: 0 };
  const queued = await db.events.where('driver_id').equals(driverId).filter((e) => e.status === 'queued' || e.status === 'uploading').toArray();
  let points = b.points, cash = b.cash_minor;
  for (const e of queued) {
    if (e.type === 'REWARD') { points += e.points; cash += e.cash_minor; } else { points -= e.points; cash -= e.cash_minor; }
  }
  return { points, cash_minor: cash };
}

async function cardFromCache(qr: string, d: CachedDriver): Promise<DriverCard> {
  const s = await offlineSnapshot();
  const vc = await db.vehicleClasses.get(d.vehicle_class_id);
  const last = await localLastReward(d.driver_id);
  const next = last ? last + s.settings.cooldownMinutes * 60_000 : null;
  return {
    driver_id: d.driver_id, name: d.name, member_type: d.member_type ?? 'driver', plate: d.plate,
    vehicle_class: { id: d.vehicle_class_id, name_ar: vc?.name_ar ?? '', reward_points: vc?.reward_points ?? 0, reward_cash_minor: vc?.reward_cash_minor ?? 0 },
    cooldown: { active: next !== null && next > now(), next_eligible_at: next && next > now() ? new Date(next).toISOString() : null },
    balance: await localBalance(d.driver_id), offline: true, qr,
  };
}

/** FR-5: scan → driver card. Online first; falls back to the local cache. */
export async function scan(qr: string): Promise<DriverCard> {
  if (navigator.onLine) {
    try {
      const c = await api.post('/v1/scanner/scan', { qr });
      return { ...c, offline: false, qr };
    } catch (e) { if (!isNetwork(e)) throw e; }
  }
  const { payload } = await verifyLocal(qr);
  return cardFromCache(qr, (await db.drivers.get(payload.mid))!);
}

function baseEvent(type: 'REWARD' | 'PURCHASE', qr: string, s: { rules_version: number }) {
  const dev = device.get()!, me = staff.get()!;
  return {
    client_event_id: uuidv7(), type, device_id: dev.device_id, scanner_member_id: me.id,
    occurred_at: new Date(now()).toISOString(), rules_version: s.rules_version, driver_proof: { qr },
  };
}

export interface RewardResult { granted: { points: number; cash_minor: number }; queued: boolean }

/** Grant online; on network failure (or when offline) apply local rules and queue (doc 06 §2). */
export async function reward(card: DriverCard, outcome: RewardOutcome, evidenceKey?: string): Promise<RewardResult> {
  const clientEventId = uuidv7();
  if (navigator.onLine && !card.offline) {
    try {
      const r = await api.post('/v1/scanner/rewards', { client_event_id: clientEventId, qr: card.qr, outcome, ...(evidenceKey ? { evidence_key: evidenceKey } : {}) });
      return { granted: r.granted, queued: false };
    } catch (e) { if (!isNetwork(e)) throw e; }
  }
  const { payload, snapshot: s } = await verifyLocal(card.qr, { purpose: 'REWARD' });
  const d = (await db.drivers.get(payload.mid))!;
  const vc = await db.vehicleClasses.get(d.vehicle_class_id);
  if (!vc) throw new LocalError('NOT_FOUND', 'Vehicle class missing from cache');
  const amounts = computeReward(outcome, { id: vc.id, rewardPoints: vc.reward_points, rewardCashMinor: vc.reward_cash_minor, active: vc.active });
  if (amounts.points + amounts.cashMinor > 0) {
    const last = await localLastReward(d.driver_id);
    if (last && last + s.settings.cooldownMinutes * 60_000 > now()) throw new LocalError('COOLDOWN_ACTIVE');
    const pending = await db.events.where('status').anyOf('queued', 'uploading').filter((e) => e.type === 'REWARD' && e.points + e.cash_minor > 0).toArray();
    if (pending.length + 1 > s.settings.offline.maxGrantsPerDevice) throw new LocalError('CAP_EXCEEDED');
    const cash = pending.reduce((a, e) => a + e.cash_minor, 0);
    if (cash + amounts.cashMinor > s.settings.offline.maxCashPerDeviceMinor) throw new LocalError('CAP_EXCEEDED');
  }
  const body = { ...baseEvent('REWARD', card.qr, s), client_event_id: clientEventId, payload: { outcome, vehicle_class_id: vc.id, ...(evidenceKey ? { evidence_key: evidenceKey } : {}) } };
  await db.events.put({
    client_event_id: clientEventId, type: 'REWARD', status: 'queued', driver_id: d.driver_id, driver_name: d.name,
    created_at: Date.now(), body, points: amounts.points, cash_minor: amounts.cashMinor,
  });
  void syncNow();
  return { granted: { points: amounts.points, cash_minor: amounts.cashMinor }, queued: true };
}

export interface CartLine { itemId: string; qty: number }

/** Online order: needs the driver's confirmation on their phone. Returns the pending order. */
export async function createOrder(card: DriverCard, lines: CartLine[], payAsset: Asset) {
  return api.post('/v1/scanner/orders', {
    client_event_id: uuidv7(), qr: card.qr, pay_asset: payAsset, items: lines.map((l) => ({ item_id: l.itemId, qty: l.qty })),
  });
}

/** Offline purchase: no driver confirmation, bounded by last-known balance and per-driver caps. */
export async function offlinePurchase(card: DriverCard, lines: CartLine[], payAsset: Asset) {
  const { payload, snapshot: s } = await verifyLocal(card.qr, { purpose: 'PURCHASE' });
  if (payAsset === 'EGP' && !s.settings.offline.cashPurchasesEnabled) throw new LocalError('CAP_EXCEEDED', 'Offline cash purchases are disabled');
  const items = await db.catalog.toArray();
  const catalog = new Map<string, CatalogItemPrice>(items.map((i) => [i.id, { id: i.id, nameAr: i.name_ar, pricePoints: i.price_points, priceCashMinor: i.price_cash_minor, active: i.active }]));
  const priced = priceOrder(lines, catalog, payAsset);
  const bal = await localBalance(payload.mid);
  const available = payAsset === 'POINTS' ? bal.points : bal.cash_minor;
  if (priced.total > available) throw new LocalError('INSUFFICIENT_FUNDS');
  const spentOffline = (await db.events.where('driver_id').equals(payload.mid)
    .filter((e) => e.type === 'PURCHASE' && (e.status === 'queued' || e.status === 'uploading')).toArray())
    .reduce((a, e) => a + (payAsset === 'POINTS' ? e.points : e.cash_minor), 0);
  const cap = payAsset === 'POINTS' ? s.settings.offline.purchaseCapPointsPerDriver : s.settings.offline.purchaseCapCashMinorPerDriver;
  if (spentOffline + priced.total > cap) throw new LocalError('CAP_EXCEEDED');
  const body = { ...baseEvent('PURCHASE', card.qr, s), payload: { items: lines.map((l) => ({ item_id: l.itemId, qty: l.qty })), pay_asset: payAsset } };
  const d = await db.drivers.get(payload.mid);
  await db.events.put({
    client_event_id: body.client_event_id, type: 'PURCHASE', status: 'queued', driver_id: payload.mid, driver_name: d?.name ?? '',
    created_at: Date.now(), body, points: payAsset === 'POINTS' ? priced.total : 0, cash_minor: payAsset === 'EGP' ? priced.total : 0,
  });
  void syncNow();
  return priced;
}

/** Driver id from a QR without verification (for display only). */
export function peekDriverId(qr: string): string | null {
  try { return parseQr(qr).payload.mid; } catch { return null; }
}
