const TZ = 'Africa/Cairo';
const num = new Intl.NumberFormat('ar-EG');
const money = new Intl.NumberFormat('ar-EG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export const fmtPoints = (n: number) => `${num.format(n)} نقطة`;
export const fmtMoney = (minor: number) => `${money.format(minor / 100)} ج.م`;
/** FOOD: units handed out from the food wallet (a count, not money). */
export const fmtAsset = (amount: number, asset: 'POINTS' | 'EGP' | 'FOOD') =>
  (asset === 'POINTS' ? fmtPoints(amount) : asset === 'FOOD' ? `${num.format(amount)} صنف` : fmtMoney(amount));
export const fmtNum = (n: number) => num.format(n);
export const fmtDateTime = (d: string | number | Date) =>
  new Intl.DateTimeFormat('ar-EG', { timeZone: TZ, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(d));
export const fmtTime = (d: string | number | Date) => new Intl.DateTimeFormat('ar-EG', { timeZone: TZ, timeStyle: 'short' }).format(new Date(d));

/** Parses "12.5" pounds into piasters. */
/** Arabic keyboards type ٠-٩ and ٫ */
export const latinNumber = (s: string) => s.trim().replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace('٫', '.');
export const WITHDRAWAL_METHODS: Record<string, string> = { instapay: 'إنستاباي', wallet: 'محفظة إلكترونية', bank: 'تحويل بنكي', cash: 'نقداً' };
export const toMinor = (pounds: string | number) => Math.round(Number(pounds) * 100);

const KIND_AR: Record<string, string> = {
  GRANT: 'مكافأة', PURCHASE: 'مشتريات', WITHDRAW_HOLD: 'طلب سحب', WITHDRAW_PAID: 'سحب مدفوع',
  WITHDRAW_RELEASE: 'إرجاع سحب', ADJUSTMENT: 'تعديل إداري',
};
export const kindText = (k: string) => KIND_AR[k] ?? k;

const STATUS_AR: Record<string, string> = {
  pending: 'قيد المراجعة', approved: 'مقبول', rejected: 'مرفوض', suspended: 'موقوف', active: 'نشط', revoked: 'ملغى',
  paid: 'مدفوع', cancelled: 'ملغى', expired: 'منتهي', pending_confirmation: 'بانتظار التأكيد', open: 'مفتوح',
  written_off: 'مشطوب', acknowledged: 'تمت المراجعة', dismissed: 'مُتجاهل', closed: 'مغلق',
};
export const statusText = (s: string) => STATUS_AR[s] ?? s;

const OUTCOME_AR: Record<string, string> = { NONE: 'بدون مكافأة', POINTS: 'نقاط', POINTS_AND_CASH: 'نقاط + نقدي' };
export const outcomeText = (o: string) => OUTCOME_AR[o] ?? o;
