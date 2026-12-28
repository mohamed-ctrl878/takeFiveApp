import { ApiError, uuidv7 } from '@tf/web-common';
import { localCard, markUsed, offlinePurchase, type CartLine } from './actions';
import { db, getSnapshot } from './db';
import { api, staff } from './session';
import { now } from './sync';

export interface Receipt {
  order_id?: string; receipt_no: number | null; rest_name: string; branch_name?: string | null; at: string; cashier_name: string; driver_name: string;
  pay_asset: 'POINTS' | 'EGP' | 'FOOD'; total: number;
  /** extra_qty: FOOD only, units given on top of the balance. */
  items: { name_snapshot: string; qty: number; unit_price: number; line_total: number; extra_qty?: number }[];
  balance_after?: number;
  /** Sold without internet: shown instead of the number, which the server gives on upload. */
  offline_code?: string;
}

/**
 * Takes the points and returns the receipt. `saleId` belongs to the cart: retrying after a lost connection sends the same
 * id, online or through the offline queue, so the driver is charged once.
 */
export async function sell(saleId: string, qr: string, lines: CartLine[], total: number): Promise<Receipt> {
  if (navigator.onLine) {
    try {
      const r = await api.post<Receipt>('/v1/scanner/kitchen/sales', {
        client_event_id: saleId, qr, expected_total: total, items: lines.map((l) => ({ item_id: l.itemId, qty: l.qty })),
      });
      await markUsed(qr, 'PURCHASE');
      return r;
    } catch (e) { if (!(e instanceof ApiError && e.isNetwork)) throw e; }
  }
  const card = await localCard(qr);
  const p = await offlinePurchase(card, lines, 'POINTS', saleId);
  return {
    receipt_no: null, offline_code: saleId.slice(-6).toUpperCase(), rest_name: (await getSnapshot())?.rest_name ?? 'Take 5', branch_name: (await getSnapshot())?.branch_name ?? null, at: new Date(now()).toISOString(),
    cashier_name: staff.get()?.name ?? '', driver_name: card.name, pay_asset: 'POINTS', total: p.total,
    items: p.lines.map((l) => ({ name_snapshot: l.nameSnapshot, qty: l.qty, unit_price: l.unitPrice, line_total: l.lineTotal })),
  };
}

export const newSaleId = uuidv7;
export const menu = async () => (await db.catalog.toArray()).filter((i) => i.active && i.price_points != null)
  .sort((a, b) => a.category.localeCompare(b.category, 'ar') || a.name_ar.localeCompare(b.name_ar, 'ar'));

// ───────── Food wallet ─────────
export interface FoodKind {
  id: string; code: string; name_ar: string; available: number; expires_at: string | null; extra_max: number; extra_used: number;
  items: { id: string; name_ar: string }[];
}
export interface FoodScan {
  person: { driver_id: string; name: string; member_type: string; plate: string | null };
  card_serial: number | null;
  manual?: boolean;
  wallet: { visit_at: string | null; valid_until: string | null; kinds: FoodKind[] };
  cashier_extra_left: number;
}
export interface ExtraRequest {
  id: string; driver_name: string; lines_text: string; reason: string; status: 'pending' | 'approved' | 'rejected' | 'expired';
  reject_reason: string | null; created_at: string; receipt_no: number | null; order_id: string | null;
}
export const foodScan = (qr: string) => api.post<FoodScan>('/v1/scanner/kitchen/scan', { qr });
/** Same `saleId` while the cart is unchanged: a retry after a lost answer hands out once. */
export const foodRedeem = (saleId: string, qr: string, lines: { item_id: string; qty: number }[], allowExtra: boolean, reason?: string) =>
  api.post<Receipt>('/v1/scanner/kitchen/redeem', { client_event_id: saleId, qr, lines, allow_extra: allowExtra, reason });
export const foodAskExtra = (key: string, qr: string, lines: { item_id: string; qty: number }[], reason: string) =>
  api.post<ExtraRequest>('/v1/scanner/kitchen/extra-requests', { client_key: key, qr, lines, reason });
