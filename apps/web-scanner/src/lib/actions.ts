import { computeReward, priceOrder, QR_FINISH_SEC, type Asset, type CatalogItemPrice, type RewardOutcome } from '@tf/domain';
import { isCardCode, parseQr, verifyQr } from '@tf/qr-protocol';
import { ApiError, isCompanion, uuidv7, type MemberType } from '@tf/web-common';
import { db, getSnapshot, type CachedDriver, type CachedNationality, type CachedRate } from './db';
import { api, device, staff } from './session';
import { now, syncNow } from './sync';

export interface RewardOptions {
  vehicles: { id: string; name_ar: string; reward_points: number; extra_points_max?: number }[];
  nationalities: CachedNationality[];
  rates: CachedRate[];
}
/** The cashier's choice for a driver. Nationality only when there are passengers. */
export interface Trip {
  vehicleId?: string; nationalityId?: string;
  /** Online only: on top of the table, with a reason from the list (the server splits it: within the limits now, the rest to the administration). */
  extra?: { points: number; cash_minor: number; reason: string };
  /** Online only: taken off this visit's reward by the cashier (not off the driver's balance). */
  reduce?: { points: number; cash_minor: number };
  /** The branch's «يدوي» gate mode, online only: with passengers, what the cashier typed. */
  manual?: { points: number; cash_minor: number };
  /** Online only: «إضافة رصيد وسحبه» — the cash of this reward is handed to the driver at once, in the same operation. */
  cashOut?: boolean;
}

export interface DriverCard {
  driver_id: string; name: string; member_type: MemberType; plate: string | null;
  /** Companions: fixed points per visit. */
  companion_points: number | null;
  /** Online scans only. */
  phone?: string; min_withdrawal_minor?: number;
  /** Ways of paying the driver that the administration has turned on, in display order. */
  withdrawal_methods?: string[];
  /** Drivers: what the cashier picks from on this visit. */
  options: RewardOptions | null;
  /** How this branch rewards drivers: the tables, or typed by the cashier («يدوي»). */
  gate?: { mode: 'tables' | 'manual'; manual_max: { points: number; cash_minor: number } };
  cooldown: { active: boolean; next_eligible_at: string | null };
  balance: { points: number; cash_minor: number };
  /** true when built from the local cache (balances are "last known") */
  offline: boolean;
  /** Online scans: what this cashier may still give today above the table without approval. */
  extra_left?: { points: number; cash_minor: number };
  /** Online gate scans: what the cashier may still take off balances today without approval. */
  deduct_left?: { points: number; cash_minor: number };
  /** Set when a printed card was scanned, not the phone. */
  card_serial?: number | null;
  /** Driver without phone or card, identified by their PIN or the administration's approval (online only). */
  manual?: boolean;
  qr: string;
}

/** A manual identification token (driver without phone or card): the server decides it, so it is never used offline. */
export const isManualToken = (qr: string) => qr.startsWith('TFMAN-');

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
async function verifyLocal(qr: string, purpose: 'SCAN' | 'REWARD' | 'PURCHASE') {
  if (isCardCode(qr)) throw new LocalError('CARD_OFFLINE'); // only the server knows whose card it is, or that it was cancelled
  const s = await offlineSnapshot();
  const p = await verifyQr(qr, { nowSec: now() / 1000, windowSec: s.settings.qrWindowSec + (purpose === 'SCAN' ? 0 : QR_FINISH_SEC), lookupDriver: lookup });
  if (await db.nonces.get(`${p.mid}:${p.n}:${purpose}`)) throw new LocalError('QR_REPLAYED');
  return { payload: p, snapshot: s };
}

/** Remembers on this device that a QR was scanned (and what it was used for), so it is refused next time even offline. */
export async function markUsed(qr: string, purpose?: 'REWARD' | 'PURCHASE') {
  if (isCardCode(qr)) return; // permanent
  const { mid, n } = parseQr(qr).payload;
  await db.nonces.bulkPut(['SCAN', ...(purpose ? [purpose] : [])].map((x) => ({ key: `${mid}:${n}:${x}`, at: Date.now() })));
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
  const companion = isCompanion(d.member_type);
  const fixed = companion && d.vehicle_class_id ? await db.vehicleClasses.get(d.vehicle_class_id) : undefined;
  const byName = (a: { name_ar: string }, b: { name_ar: string }) => a.name_ar.localeCompare(b.name_ar, 'ar');
  const last = await localLastReward(d.driver_id);
  const next = last ? last + s.settings.cooldownMinutes * 60_000 : null;
  return {
    driver_id: d.driver_id, name: d.name, member_type: d.member_type ?? 'driver', plate: d.plate,
    companion_points: companion ? fixed?.reward_points ?? 0 : null,
    options: companion ? null : {
      vehicles: (await db.vehicleClasses.filter((v) => v.active && v.member_type === 'driver').toArray()).sort(byName),
      nationalities: (await db.nationalities.toArray()).sort(byName), rates: await db.rates.toArray(),
    },
    gate: { mode: s.settings.gateMode ?? 'tables', manual_max: { points: s.settings.manualRewardMax?.points ?? 0, cash_minor: s.settings.manualRewardMax?.cashMinor ?? 0 } },
    cooldown: { active: next !== null && next > now(), next_eligible_at: next && next > now() ? new Date(next).toISOString() : null },
    balance: await localBalance(d.driver_id), offline: true, qr,
  };
}

/** FR-5: scan → driver card. Online first; falls back to the local cache. The scan ends the QR. */
export async function scan(qr: string): Promise<DriverCard> {
  if (isManualToken(qr)) return { ...(await api.post('/v1/scanner/scan', { qr })), offline: false, qr };
  if (navigator.onLine) {
    try {
      const c = await api.post('/v1/scanner/scan', { qr });
      await markUsed(qr);
      return { ...c, offline: false, qr };
    } catch (e) { if (!isNetwork(e)) throw e; }
  }
  const card = await localCard(qr);
  await markUsed(qr);
  return card;
}

/** Card from the cache without ending the QR: the kitchen ends it only when the sale is saved. */
export async function localCard(qr: string): Promise<DriverCard> {
  const { payload } = await verifyLocal(qr, 'SCAN');
  return cardFromCache(qr, (await db.drivers.get(payload.mid))!);
}

function baseEvent(type: 'REWARD' | 'PURCHASE', qr: string, s: { rules_version: number }) {
  const dev = device.get()!, me = staff.get()!;
  return {
    client_event_id: uuidv7(), type, device_id: dev.device_id, scanner_member_id: me.id,
    occurred_at: new Date(now()).toISOString(), rules_version: s.rules_version, driver_proof: { qr },
  };
}

export interface RewardResult {
  granted: { points: number; cash_minor: number }; queued: boolean; food?: { name_ar: string; qty: number }[];
  extra?: { given: { points: number; cash_minor: number }; requested: { id: string; asset: 'POINTS' | 'EGP'; amount: number }[] };
  /** Online: the driver's balance after the operation. */
  driver_balance?: { points: number; cash_minor: number };
  /** Set when the reward's cash was paid out at once (null: asked, but there was no cash to pay). */
  cash_out?: { id: string; amount_minor: number; reference: string } | null;
}

/** Grant online; on network failure (or when offline) apply local rules and queue (doc 06 §2). */
export async function reward(card: DriverCard, outcome: RewardOutcome, trip: Trip = {}, evidenceKey?: string): Promise<RewardResult> {
  const clientEventId = uuidv7();
  const picked = { ...(trip.vehicleId ? { vehicle_class_id: trip.vehicleId } : {}), ...(trip.nationalityId ? { nationality_id: trip.nationalityId } : {}) };
  const extra = trip.extra && (trip.extra.points > 0 || trip.extra.cash_minor > 0) ? trip.extra : undefined;
  // An extra is decided by the server (limits, the cashier's day, the administration): never queued offline.
  if (extra && (!navigator.onLine || card.offline)) throw new ApiError('NETWORK', 0, { detail: 'الزيادة تحتاج اتصالاً بالإنترنت' });
  // Money handed over must be on the server first: never queued offline.
  const reduce = trip.reduce && (trip.reduce.points > 0 || trip.reduce.cash_minor > 0) ? trip.reduce : undefined;
  if (reduce && (!navigator.onLine || card.offline)) throw new ApiError('NETWORK', 0, { detail: 'تخفيض المكافأة يحتاج اتصالاً بالإنترنت' });
  // The «يدوي» gate mode is decided by the server only.
  const manualMode = card.gate?.mode === 'manual' && !!card.options;
  if (manualMode && (!navigator.onLine || card.offline)) throw new ApiError('NETWORK', 0, { detail: 'المكافأة اليدوية تحتاج اتصالاً بالإنترنت' });
  if (trip.cashOut && (!navigator.onLine || card.offline)) throw new ApiError('NETWORK', 0, { detail: 'إضافة الرصيد وسحبه تحتاج اتصالاً بالإنترنت' });
  if (navigator.onLine && !card.offline) {
    try {
      const r = await api.post('/v1/scanner/rewards', {
        client_event_id: clientEventId, qr: card.qr, outcome, ...picked, ...(evidenceKey ? { evidence_key: evidenceKey } : {}), ...(extra ? { extra } : {}), ...(reduce ? { reduce } : {}), ...(trip.manual ? { manual: trip.manual } : {}), ...(trip.cashOut ? { cash_out: true } : {}),
      });
      return { granted: r.granted, queued: false, food: r.food, extra: r.extra, driver_balance: r.driver_balance, cash_out: r.cash_out };
    } catch (e) { if (!isNetwork(e) || extra || reduce || trip.cashOut || card.manual || manualMode) throw e; }
  }
  if (card.manual) throw new ApiError('NETWORK', 0, { detail: 'الخدمة بدون هاتف تحتاج اتصالاً بالإنترنت' });
  const { payload, snapshot: s } = await verifyLocal(card.qr, 'REWARD');
  const d = (await db.drivers.get(payload.mid))!;
  const classId = isCompanion(d.member_type) ? d.vehicle_class_id : trip.vehicleId;
  const vc = classId ? await db.vehicleClasses.get(classId) : undefined;
  if (!vc && outcome !== 'NONE') throw new LocalError('NOT_FOUND', 'Vehicle missing from cache');
  const rate = outcome === 'POINTS_AND_CASH'
    ? (await db.rates.toArray()).find((r) => r.vehicle_class_id === trip.vehicleId && r.nationality_id === trip.nationalityId) : undefined;
  if (outcome === 'POINTS_AND_CASH' && !rate) throw new LocalError('RATE_NOT_SET');
  const amounts = !vc ? { points: 0, cashMinor: 0 }
    : computeReward(outcome, { id: vc.id, rewardPoints: vc.reward_points, rewardCashMinor: rate?.cash_minor ?? 0, active: vc.active });
  if (amounts.points + amounts.cashMinor > 0) {
    const last = await localLastReward(d.driver_id);
    if (last && last + s.settings.cooldownMinutes * 60_000 > now()) throw new LocalError('COOLDOWN_ACTIVE');
    const pending = await db.events.where('status').anyOf('queued', 'uploading').filter((e) => e.type === 'REWARD' && e.points + e.cash_minor > 0).toArray();
    if (pending.length + 1 > s.settings.offline.maxGrantsPerDevice) throw new LocalError('CAP_EXCEEDED');
    const cash = pending.reduce((a, e) => a + e.cash_minor, 0);
    if (cash + amounts.cashMinor > s.settings.offline.maxCashPerDeviceMinor) throw new LocalError('CAP_EXCEEDED');
  }
  const body = { ...baseEvent('REWARD', card.qr, s), client_event_id: clientEventId, payload: { outcome, ...picked, ...(evidenceKey ? { evidence_key: evidenceKey } : {}) } };
  await db.events.put({
    client_event_id: clientEventId, type: 'REWARD', status: 'queued', driver_id: d.driver_id, driver_name: d.name,
    created_at: Date.now(), body, points: amounts.points, cash_minor: amounts.cashMinor,
  });
  await markUsed(card.qr, 'REWARD');
  void syncNow();
  return { granted: { points: amounts.points, cash_minor: amounts.cashMinor }, queued: true };
}

export interface CartLine { itemId: string; qty: number }

/** Online order: needs the driver's confirmation on their phone, except with a printed card, which pays at once. */
export async function createOrder(card: DriverCard, lines: CartLine[], payAsset: Asset, clientEventId = uuidv7()) {
  return api.post('/v1/scanner/orders', {
    client_event_id: clientEventId, qr: card.qr, pay_asset: payAsset, items: lines.map((l) => ({ item_id: l.itemId, qty: l.qty })),
  });
}

/** Offline purchase: no driver confirmation, bounded by last-known balance and per-driver caps. */
export async function offlinePurchase(card: DriverCard, lines: CartLine[], payAsset: Asset, clientEventId?: string) {
  const { payload, snapshot: s } = await verifyLocal(card.qr, 'PURCHASE');
  if (payAsset === 'EGP' && !s.settings.offline.cashPurchasesEnabled) throw new LocalError('OFFLINE_CASH_OFF');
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
  const body = { ...baseEvent('PURCHASE', card.qr, s), ...(clientEventId ? { client_event_id: clientEventId } : {}), payload: { items: lines.map((l) => ({ item_id: l.itemId, qty: l.qty })), pay_asset: payAsset } };
  const d = await db.drivers.get(payload.mid);
  await db.events.put({
    client_event_id: body.client_event_id, type: 'PURCHASE', status: 'queued', driver_id: payload.mid, driver_name: d?.name ?? '',
    created_at: Date.now(), body, points: payAsset === 'POINTS' ? priced.total : 0, cash_minor: payAsset === 'EGP' ? priced.total : 0,
  });
  await markUsed(card.qr, 'PURCHASE');
  void syncNow();
  return priced;
}

/** Driver id from a QR without verification (for display only). */
export function peekDriverId(qr: string): string | null {
  try { return parseQr(qr).payload.mid; } catch { return null; }
}
