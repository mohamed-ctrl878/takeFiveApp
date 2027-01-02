import { DomainError, orderConfirmationMessage, priceOrder, type Asset, type CatalogItemPrice, type OrderLineInput } from '@tf/domain';
import { importPublicKey, verifyBytes } from '@tf/qr-protocol';
import { many, one, type Db } from '../db.js';
import { balances, post } from '../ledger/ledger.js';
import { audit, type AuditActor } from './audit.js';
import { notifyUser, type RealtimeEvent } from './notify.js';
import { getRest, restFor } from './settings.js';
import { branchOf } from './branches.js';

/** Prices of items. With `at`: an item not sold in that branch counts as unavailable. */
export async function loadCatalog(c: Db, itemIds?: string[], at?: string | null): Promise<Map<string, CatalogItemPrice>> {
  const rows = itemIds
    ? await many(c, `SELECT *, branch_ids::text[] AS branch_ids FROM catalog_items WHERE id = ANY($1::uuid[])`, [itemIds.filter((x) => /^[0-9a-f-]{36}$/i.test(x))])
    : await many(c, `SELECT *, branch_ids::text[] AS branch_ids FROM catalog_items`);
  const soldHere = (r: { branch_ids: string[] }) => !at || !r.branch_ids.length || r.branch_ids.includes(at);
  return new Map(rows.map((r) => [r.id, {
    id: r.id, nameAr: r.name_ar, pricePoints: r.price_points, priceCashMinor: r.price_cash_minor, active: r.active && soldHere(r),
  }]));
}

/** The administration can stop buying with points (they still add up). */
async function assertPointsSpending(c: Db, payAsset: string) {
  if (payAsset !== 'POINTS') return;
  const { settings } = await getRest(c);
  if (!settings.pointsSpendingEnabled) throw new DomainError('POINTS_SPENDING_OFF', 'Buying with points is turned off');
}

async function insertOrder(c: Db, a: {
  driverId: string; scannerId: string; deviceId: string | null; payAsset: Asset; total: number; status: string;
  source: string; clientEventId: string; expiresAt: Date | null; occurredAt: Date;
  lines: { itemId: string; nameSnapshot: string; qty: number; unitPrice: number; lineTotal: number }[];
}) {
  const o = await one(c,
    `INSERT INTO orders (driver_id, scanner_id, device_id, pay_asset, total, status, source, client_event_id, expires_at, occurred_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [a.driverId, a.scannerId, a.deviceId, a.payAsset, a.total, a.status, a.source, a.clientEventId, a.expiresAt, a.occurredAt]);
  for (const l of a.lines) {
    await c.query(`INSERT INTO order_items (order_id, item_id, name_snapshot, qty, unit_price, line_total) VALUES ($1,$2,$3,$4,$5,$6)`,
      [o.id, l.itemId, l.nameSnapshot, l.qty, l.unitPrice, l.lineTotal]);
  }
  return o.id as string;
}

export async function orderView(c: Db, orderId: string) {
  const o = await one(c, `SELECT * FROM orders WHERE id = $1`, [orderId]);
  if (!o) throw new DomainError('NOT_FOUND', 'Order not found');
  const items = await many(c, `SELECT item_id, name_snapshot, qty, unit_price, line_total FROM order_items WHERE order_id = $1`, [orderId]);
  return {
    order_id: o.id, driver_id: o.driver_id, scanner_id: o.scanner_id, status: o.status, pay_asset: o.pay_asset, total: o.total,
    source: o.source, items, expires_at: o.expires_at, confirmed_at: o.confirmed_at, txn_id: o.txn_id, created_at: o.created_at,
    confirm_message: orderConfirmationMessage({ orderId: o.id, payAsset: o.pay_asset, total: o.total }),
  };
}

/** FR-10/FR-11: scanner creates an order; the driver confirms the exact total on their phone. */
export async function createOnlineOrder(c: Db, a: {
  driverId: string; scannerId: string; deviceId: string | null; items: OrderLineInput[]; payAsset: Asset;
  clientEventId: string; actor: AuditActor; /** Paid by printed card: no confirmation on the phone. */ card?: string;
}): Promise<{ order: Awaited<ReturnType<typeof orderView>>; realtime: RealtimeEvent[]; replayed: boolean }> {
  const ex = await one(c, `SELECT id, driver_id FROM orders WHERE client_event_id = $1`, [a.clientEventId]);
  if (ex && ex.driver_id !== a.driverId) throw new DomainError('CONFLICT', 'This sale was already charged to another account');
  if (ex) return { order: await orderView(c, ex.id), realtime: [], replayed: true };
  await assertPointsSpending(c, a.payAsset);
  const { settings } = await getRest(c);
  const here = await branchOf(c, a.scannerId);
  const priced = priceOrder(a.items, await loadCatalog(c, a.items.map((i) => i.itemId), here), a.payAsset);
  // Only what can be used in the cashier's branch.
  const bal = await balances(c, a.driverId, here);
  const available = a.payAsset === 'POINTS' ? bal.points : bal.cash_minor;
  if (available < priced.total) throw new DomainError('INSUFFICIENT_FUNDS', 'Balance too low', { available, total: priced.total });
  const expiresAt = new Date(Date.now() + settings.orderConfirmTimeoutSec * 1000);
  const id = await insertOrder(c, {
    driverId: a.driverId, scannerId: a.scannerId, deviceId: a.deviceId, payAsset: a.payAsset, total: priced.total,
    status: 'pending_confirmation', source: 'online', clientEventId: a.clientEventId, expiresAt, occurredAt: new Date(), lines: priced.lines,
  });
  await audit(c, a.actor, 'order.create', 'order', id, { driver_id: a.driverId, total: priced.total, pay_asset: a.payAsset });
  if (a.card) {
    const o = await one(c, `SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [id]);
    return { ...(await payOrder(c, o, { kid: a.card, signature: null }, a.actor)), replayed: false };
  }
  const order = await orderView(c, id);
  return { order, realtime: [{ userId: a.driverId, event: 'order.confirmation_requested', data: order }], replayed: false };
}

/** Driver confirms with a signature by their active device key over the canonical message (T7). */
export async function confirmOrder(c: Db, a: { driverId: string; orderId: string; kid: string; signature: string; actor: AuditActor }) {
  const o = await one(c, `SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [a.orderId]);
  if (!o || o.driver_id !== a.driverId) throw new DomainError('NOT_FOUND', 'Order not found');
  if (o.status === 'paid') return { order: await orderView(c, o.id), realtime: [] as RealtimeEvent[] };
  if (o.status !== 'pending_confirmation') throw new DomainError('ORDER_NOT_PENDING', `Order is ${o.status}`);
  if (new Date(o.expires_at) <= new Date()) {
    await c.query(`UPDATE orders SET status = 'expired' WHERE id = $1`, [o.id]);
    throw new DomainError('ORDER_EXPIRED', 'Order expired');
  }
  const key = await one(c, `SELECT public_jwk FROM driver_devices WHERE user_id = $1 AND kid = $2 AND status = 'active'`, [a.driverId, a.kid]);
  if (!key) throw new DomainError('DEVICE_REVOKED', 'Device key not active');
  const msg = orderConfirmationMessage({ orderId: o.id, payAsset: o.pay_asset, total: o.total });
  const ok = await verifyBytes(await importPublicKey(key.public_jwk), new Uint8Array(new TextEncoder().encode(msg)), a.signature);
  if (!ok) throw new DomainError('QR_SIGNATURE_INVALID', 'Confirmation signature invalid');
  return payOrder(c, o, a, a.actor);
}

/** Charges a pending order (row already locked). */
async function payOrder(c: Db, o: any, a: { kid: string; signature: string | null }, actor: AuditActor) {
  const driverId: string = o.driver_id;
  const r = await post(c, {
    kind: 'PURCHASE', idempotencyKey: `purchase:${o.client_event_id}`, actorId: o.scanner_id, deviceId: o.device_id,
    sourceType: 'order', sourceId: o.id, occurredAt: new Date(o.occurred_at), meta: { confirmed_by: a.signature ? driverId : 'card', kid: a.kid },
    legs: o.pay_asset === 'POINTS'
      ? [{ driver: driverId, asset: 'POINTS', amount: -o.total, at: o.branch_id }, { system: 'SALES_POINTS', asset: 'POINTS', amount: o.total }]
      : [{ driver: driverId, asset: 'EGP', amount: -o.total, at: o.branch_id }, { system: 'SALES_EGP', asset: 'EGP', amount: o.total }],
  });
  await c.query(
    `UPDATE orders SET status='paid', confirmed_at=now(), confirmation_kid=$2, confirmation_sig=$3, txn_id=$4 WHERE id=$1`,
    [o.id, a.kid, a.signature, r.txnId]);
  await audit(c, actor, 'order.confirm', 'order', o.id, { total: o.total, pay_asset: o.pay_asset });
  const order = await orderView(c, o.id);
  const bal = await balances(c, driverId, o.branch_id);
  await notifyUser(c, driverId, 'purchase', 'تم الدفع', o.pay_asset === 'POINTS' ? `${o.total} نقطة` : `${(o.total / 100).toFixed(2)} ج.م`, { order_id: o.id });
  return {
    order,
    realtime: [
      { userId: o.scanner_id, event: 'order.paid', data: order },
      { userId: driverId, event: 'wallet.updated', data: { balance: bal, reason: 'purchase' } },
    ] as RealtimeEvent[],
  };
}

export async function cancelOrder(c: Db, a: { orderId: string; userId: string; byDriver: boolean; actor: AuditActor }) {
  const o = await one(c, `SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [a.orderId]);
  if (!o || (a.byDriver ? o.driver_id : o.scanner_id) !== a.userId) throw new DomainError('NOT_FOUND', 'Order not found');
  if (o.status !== 'pending_confirmation') throw new DomainError('ORDER_NOT_PENDING', `Order is ${o.status}`);
  await c.query(`UPDATE orders SET status = 'cancelled' WHERE id = $1`, [o.id]);
  await audit(c, a.actor, a.byDriver ? 'order.decline' : 'order.cancel', 'order', o.id);
  const order = await orderView(c, o.id);
  return { order, realtime: [
    { userId: o.driver_id, event: 'order.cancelled', data: order },
    { userId: o.scanner_id, event: 'order.cancelled', data: order },
  ] as RealtimeEvent[] };
}

/** Expires stale pending orders (called by the worker and lazily). */
export async function expireOrders(c: Db): Promise<number> {
  const r = await c.query(`UPDATE orders SET status='expired' WHERE status='pending_confirmation' AND expires_at <= now()`);
  return r.rowCount ?? 0;
}

/**
 * Offline purchase (doc 06 §2): no driver confirmation; bounded by caps; posted directly.
 * Throws INSUFFICIENT_FUNDS / CAP_EXCEEDED for the sync service to flag.
 */
export async function postOfflinePurchase(c: Db, a: {
  driverId: string; scannerId: string; deviceId: string; items: OrderLineInput[]; payAsset: Asset;
  clientEventId: string; occurredAt: Date; offlineWindow: { from: Date | string; to: Date | string }; actor: AuditActor; skipChecks?: boolean;
  extraMeta?: Record<string, unknown>;
}) {
  const ex = await one(c, `SELECT id FROM orders WHERE client_event_id = $1`, [a.clientEventId]);
  if (ex) return { order: await orderView(c, ex.id), replayed: true, realtime: [] as RealtimeEvent[] };
  if (!a.skipChecks) await assertPointsSpending(c, a.payAsset);
  const { settings } = await restFor(c, a.scannerId);
  // Sold offline from the tablet's own list; a sale the administration accepts later is not checked again.
  const priced = priceOrder(a.items, await loadCatalog(c, a.items.map((i) => i.itemId), a.skipChecks ? null : await branchOf(c, a.scannerId)), a.payAsset);
  if (!a.skipChecks) {
    if (a.payAsset === 'EGP' && !settings.offline.cashPurchasesEnabled) {
      throw new DomainError('CAP_EXCEEDED', 'Offline cash purchases are disabled');
    }
    const cap = a.payAsset === 'POINTS' ? settings.offline.purchaseCapPointsPerDriver : settings.offline.purchaseCapCashMinorPerDriver;
    const spent = await one(c,
      `SELECT COALESCE(SUM(total),0)::bigint AS s FROM orders
       WHERE driver_id=$1 AND source='offline' AND status='paid' AND pay_asset=$2 AND occurred_at >= $3 AND occurred_at < $4`,
      [a.driverId, a.payAsset, a.offlineWindow.from, a.offlineWindow.to]);
    if (spent.s + priced.total > cap) throw new DomainError('CAP_EXCEEDED', 'Offline purchase cap per driver exceeded');
  }
  const id = await insertOrder(c, {
    driverId: a.driverId, scannerId: a.scannerId, deviceId: a.deviceId, payAsset: a.payAsset, total: priced.total,
    status: 'paid', source: a.skipChecks ? 'admin' : 'offline', clientEventId: a.clientEventId, expiresAt: null,
    occurredAt: a.occurredAt, lines: priced.lines,
  });
  const at = await branchOf(c, a.scannerId);
  const r = await post(c, {
    kind: 'PURCHASE', idempotencyKey: `purchase:${a.clientEventId}`, actorId: a.actor.userId, deviceId: a.deviceId,
    sourceType: 'order', sourceId: id, occurredAt: a.occurredAt, meta: { source: 'offline', ...(a.extraMeta ?? {}) },
    legs: a.payAsset === 'POINTS'
      ? [{ driver: a.driverId, asset: 'POINTS', amount: -priced.total, at }, { system: 'SALES_POINTS', asset: 'POINTS', amount: priced.total }]
      : [{ driver: a.driverId, asset: 'EGP', amount: -priced.total, at }, { system: 'SALES_EGP', asset: 'EGP', amount: priced.total }],
  });
  await c.query(`UPDATE orders SET txn_id = $2, confirmed_at = now() WHERE id = $1`, [id, r.txnId]);
  await audit(c, a.actor, 'order.offline', 'order', id, { driver_id: a.driverId, total: priced.total, pay_asset: a.payAsset });
  await notifyUser(c, a.driverId, 'purchase', 'تم خصم مشتريات', `${priced.total} ${a.payAsset === 'POINTS' ? 'نقطة' : 'قرش'}`, { order_id: id });
  const bal = await balances(c, a.driverId, at);
  return { order: await orderView(c, id), replayed: false,
    realtime: [{ userId: a.driverId, event: 'wallet.updated', data: { balance: bal, reason: 'purchase' } }] as RealtimeEvent[] };
}

const itemsText = (lines: { name_snapshot: string; qty: number }[]) => lines.map((l) => `${l.name_snapshot} × ${l.qty}`).join('، ');

/** What is printed. `scannerId` limits it to the cashier's own sales. */
export async function orderReceipt(c: Db, orderId: string, scannerId: string) {
  const o = await one(c,
    `SELECT o.id, o.receipt_no, o.status, o.pay_asset, o.total, o.source, o.occurred_at, o.driver_id, d.name AS driver_name, s.name AS cashier_name,
       (SELECT name_ar FROM branches WHERE id = o.branch_id) AS branch_name
     FROM orders o JOIN users d ON d.id = o.driver_id JOIN users s ON s.id = o.scanner_id WHERE o.id = $1 AND o.scanner_id = $2`, [orderId, scannerId]);
  if (!o) throw new DomainError('NOT_FOUND', 'Order not found');
  if (o.status !== 'paid') throw new DomainError('INVALID_STATE', 'Only paid orders have a receipt');
  const items = await many(c, `SELECT name_snapshot, qty, unit_price, line_total, extra_qty FROM order_items WHERE order_id = $1 ORDER BY name_snapshot`, [orderId]);
  const { name } = await getRest(c);
  return {
    order_id: o.id as string, receipt_no: o.receipt_no as number, rest_name: name, branch_name: o.branch_name as string, at: o.occurred_at as string, cashier_name: o.cashier_name as string,
    driver_id: o.driver_id as string, driver_name: o.driver_name as string, pay_asset: o.pay_asset as Asset | 'FOOD', total: o.total as number,
    items: items as { name_snapshot: string; qty: number; unit_price: number; line_total: number; extra_qty: number }[],
  };
}

/**
 * Kitchen sale: points are taken at once, the QR (signed by the driver's phone, valid for seconds, single use) is the consent.
 * `expectedTotal` is what the cashier saw; a price edited in between stops the sale instead of charging another amount.
 */
export async function sellByQr(c: Db, a: {
  driverId: string; kid: string; scannerId: string; deviceId: string | null; items: OrderLineInput[]; expectedTotal: number;
  clientEventId: string; actor: AuditActor;
}) {
  const ex = await one(c, `SELECT id, driver_id FROM orders WHERE client_event_id = $1`, [a.clientEventId]);
  if (ex) {
    if (ex.driver_id !== a.driverId) throw new DomainError('CONFLICT', 'This sale was already charged to another account');
    return { receipt: await orderReceipt(c, ex.id, a.scannerId), realtime: [] as RealtimeEvent[], replayed: true };
  }
  await assertPointsSpending(c, 'POINTS');
  const at = await branchOf(c, a.scannerId);
  const priced = priceOrder(a.items, await loadCatalog(c, a.items.map((i) => i.itemId), at), 'POINTS');
  if (priced.total !== a.expectedTotal) throw new DomainError('PRICE_CHANGED', 'Prices changed', { total: priced.total });
  const { points } = await balances(c, a.driverId, at);
  if (points < priced.total) throw new DomainError('INSUFFICIENT_FUNDS', 'Balance too low', { points, total: priced.total });
  const now = new Date();
  const id = await insertOrder(c, {
    driverId: a.driverId, scannerId: a.scannerId, deviceId: a.deviceId, payAsset: 'POINTS', total: priced.total,
    status: 'paid', source: 'online', clientEventId: a.clientEventId, expiresAt: null, occurredAt: now, lines: priced.lines,
  });
  const r = await post(c, {
    kind: 'PURCHASE', idempotencyKey: `purchase:${a.clientEventId}`, actorId: a.scannerId, deviceId: a.deviceId ?? undefined,
    sourceType: 'order', sourceId: id, occurredAt: now, meta: { confirmed_by: 'qr', kid: a.kid },
    legs: [{ driver: a.driverId, asset: 'POINTS', amount: -priced.total, at }, { system: 'SALES_POINTS', asset: 'POINTS', amount: priced.total }],
  });
  await c.query(`UPDATE orders SET txn_id = $2, confirmed_at = now() WHERE id = $1`, [id, r.txnId]);
  await audit(c, a.actor, 'order.sale', 'order', id, { driver_id: a.driverId, total: priced.total, pay_asset: 'POINTS' });
  const receipt = await orderReceipt(c, id, a.scannerId);
  await notifyUser(c, a.driverId, 'purchase', `تم خصم ${priced.total} نقطة`, `إيصال ${receipt.receipt_no}: ${itemsText(receipt.items)}`, { order_id: id });
  const balance = await balances(c, a.driverId, at);
  return {
    receipt: { ...receipt, balance_after: balance.points }, replayed: false,
    realtime: [{ userId: a.driverId, event: 'wallet.updated', data: { balance, reason: 'purchase' } }] as RealtimeEvent[],
  };
}
