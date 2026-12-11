import { DomainError } from './errors.js';

export type Asset = 'POINTS' | 'EGP';

export interface CatalogItemPrice {
  id: string;
  nameAr: string;
  pricePoints: number | null;
  priceCashMinor: number | null;
  active: boolean;
}

export interface OrderLineInput {
  itemId: string;
  qty: number;
}

export interface PricedLine {
  itemId: string;
  nameSnapshot: string;
  qty: number;
  unitPrice: number;
  lineTotal: number;
}

export interface PricedOrder {
  payAsset: Asset;
  lines: PricedLine[];
  total: number;
}

/** BR-6, FR-10: price from catalog snapshot; points pay only for items priced in points. */
export function priceOrder(
  lines: OrderLineInput[],
  catalog: ReadonlyMap<string, CatalogItemPrice>,
  payAsset: Asset,
): PricedOrder {
  if (lines.length === 0) throw new DomainError('VALIDATION_FAILED', 'Order has no items');
  const merged = new Map<string, number>();
  for (const l of lines) {
    if (!Number.isInteger(l.qty) || l.qty <= 0 || l.qty > 100) {
      throw new DomainError('VALIDATION_FAILED', 'Quantity must be an integer 1..100');
    }
    merged.set(l.itemId, (merged.get(l.itemId) ?? 0) + l.qty);
  }
  const priced: PricedLine[] = [];
  let total = 0;
  for (const [itemId, qty] of merged) {
    const item = catalog.get(itemId);
    if (!item || !item.active) throw new DomainError('ITEM_UNAVAILABLE', 'Item not available', { itemId });
    const unit = payAsset === 'POINTS' ? item.pricePoints : item.priceCashMinor;
    if (unit === null || unit === undefined) {
      throw new DomainError('ITEM_NOT_PRICED_IN_ASSET', 'Item has no price in this asset', { itemId, payAsset });
    }
    const lineTotal = unit * qty;
    priced.push({ itemId, nameSnapshot: item.nameAr, qty, unitPrice: unit, lineTotal });
    total += lineTotal;
  }
  if (!Number.isSafeInteger(total)) throw new DomainError('VALIDATION_FAILED', 'Total overflow');
  return { payAsset, lines: priced, total };
}

/** Canonical string a driver signs to confirm an order (doc 04 §5). */
export function orderConfirmationMessage(o: { orderId: string; payAsset: Asset; total: number }): string {
  return `tf-order-confirm:v1:${o.orderId}:${o.payAsset}:${o.total}`;
}
