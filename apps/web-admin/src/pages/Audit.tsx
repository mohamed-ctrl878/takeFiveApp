import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Banknote, Car, Cog, CreditCard, Gift, MonitorSmartphone, ScrollText, Settings2, ShieldCheck, ShoppingBag, WifiOff } from 'lucide-react';
import {
  Empty, ErrorBox, Field, fmtAsset, fmtDateTime, fmtMoney, fmtNum, fmtPoints, ic, MEMBER_TYPE_AR, type MemberType, outcomeText, PageHead, reasonText, Spinner, statusText, useLoad,
} from '@tf/web-common';
import { api } from '../lib';
import { FIELDS, ROLE_AR, STATION_AR, UNIT } from './Config';
import { METHODS, RULES } from './Queues';
import { serialText } from '../card-image';

type Asset = 'POINTS' | 'EGP';
interface Entry {
  id: number; at: string; action: string; entity_type: string; entity_id: string | null; ip: string | null;
  actor_name: string | null; actor_role: string | null; diff: Record<string, any>;
  target: { id: string; name: string | null; role: string; type: MemberType | null } | null;
  about: {
    cashier?: string; device?: string; kid?: string; item?: string; vehicle_class?: string; nationality?: string; bank_reference?: string; staff?: string[]; grant_reason?: string; receipt_no?: number;
    asset?: Asset; amount?: number; method?: string; reference?: string; items?: { name: string; qty: number }[];
    rule?: string; flag_type?: string; flag_reason?: string; flag_outcome?: string; flag_asset?: string;
  };
}
type Row = [label: string, value: ReactNode] | false | '' | 0 | null | undefined;

const ACTION_AR: Record<string, string> = {
  'auth.mfa_enabled': 'فعّل المصادقة الثنائية', 'auth.otp_login': 'دخل التطبيق برمز تحقق', 'auth.staff_login': 'سجّل الدخول',
  'setup.owner_created': 'أنشأ حساب المالك', 'auth.reset_login': 'أعاد ضبط الدخول لحساب',
  'catalog_item.create': 'أضاف صنفاً', 'catalog_item.update': 'عدّل صنفاً', 'vehicle_class.create': 'أضاف مركبة', 'vehicle_class.update': 'عدّل نقاط أو بيانات',
  'nationality.create': 'أضاف جنسية', 'nationality.update': 'عدّل جنسية', 'vehicle_rate.create': 'حدّد سعر رحلة', 'vehicle_rate.update': 'عدّل سعر رحلة',
  'driver.pii_read': 'اطّلع على بيانات', 'driver.register': 'أرسل طلب تسجيل', 'driver.register_by_staff': 'سجّل من الإدارة', 'driver.resubmit': 'أعاد إرسال بيانات التسجيل',
  'driver.approve': 'قبل حساب', 'driver.reject': 'رفض حساب', 'driver.suspend': 'أوقف حساب', 'driver.reinstate': 'أعاد تفعيل حساب',
  'driver_device.register': 'سجّل هاتفاً جديداً', 'driver_device.first_activate': 'فعّل أول هاتف له', 'driver_device.approve': 'وافق على هاتف', 'driver_device.revoke': 'ألغى هاتف',
  'card.create': 'أنشأ كروتاً مطبوعة', 'card.print': 'طبع كروتاً', 'card.link': 'ربط كارتاً بحساب', 'card.cancel': 'ألغى كارتاً',
  'ledger.adjustment': 'عدّل رصيد', 'ledger.grant': 'منح', 'order.create': 'أنشأ طلب بيع لـ', 'order.confirm': 'أكّد الدفع للاستراحة', 'order.offline': 'باع بدون إنترنت لـ', 'order.sale': 'باع من المطبخ لـ',
  'order.decline': 'رفض طلب الدفع', 'order.cancel': 'ألغى طلب بيع لـ', 'visit.record': 'سجّل زيارة لـ',
  'scanner_device.create': 'أنشأ جهاز كاشير', 'scanner_device.bind': 'غيّر موظفي جهاز', 'scanner_device.revoke': 'ألغى جهاز كاشير',
  'settings.update': 'غيّر الإعدادات', 'staff.create': 'أضاف الموظف', 'staff.update': 'عدّل حساب الموظف',
  'withdrawal.pii_read': 'اطّلع على وجهة سحب', 'withdrawal.request': 'طلب سحب رصيد', 'withdrawal.approve': 'وافق على سحب', 'withdrawal.pay': 'حوّل مبلغ السحب إلى',
  'withdrawal.reject': 'رفض سحب', 'withdrawal.cancel': 'ألغى طلب السحب', 'withdrawal.counter': 'سحب مالاً بعد مسح الرمز لـ',
  'grant_request.create': 'طلب إضافة رصيد يدوية إلى', 'grant_request.approve': 'وافق على إضافة رصيد إلى', 'grant_request.reject': 'رفض إضافة رصيد إلى',
  'sync.flagged': 'أرسل عملية بدون إنترنت أُحيلت للمراجعة', 'flagged.approve': 'وافق على عملية مُحالة', 'flagged.reject': 'رفض عملية مُحالة', 'flagged.write_off': 'شطب عملية كخسارة',
  'alert.ack': 'راجع تنبيهاً', 'alert.dismiss': 'تجاهل تنبيهاً',
  'staff_report.cash_in': 'أبلغ باستلام نقدية من الإدارة', 'staff_report.cash_out': 'أبلغ بتسليم نقدية للإدارة',
  'staff_report.stock_in': 'أبلغ باستلام خامات', 'staff_report.stock_count': 'أرسل جرد المتبقي',
  'staff_report.approve': 'اعتمد تقرير كاشير', 'staff_report.reject': 'رفض تقرير كاشير',
  'stock_material.create': 'أضاف خامة', 'stock_material.update': 'عدّل خامة',
};
const ENTITY_AR: Record<string, string> = {
  visit: 'الزيارات', order: 'المبيعات', withdrawal: 'السحوبات', grant_request: 'طلبات إضافة الرصيد', driver: 'السائقون والمرافقون', driver_device: 'الهواتف', card: 'الكروت المطبوعة', user: 'الموظفون والدخول',
  scanner_device: 'أجهزة الكاشير', catalog_item: 'الأصناف', vehicle_class: 'المركبات والنقاط', nationality: 'الجنسيات', vehicle_rate: 'أسعار الرحلات', flagged_event: 'العمليات المُحالة', rest_settings: 'الإعدادات', anomaly_alert: 'التنبيهات',
  staff_report: 'تقارير الكاشيرات', stock_material: 'الخامات',
};
const SOURCE_AR: Record<string, string> = { online: 'مباشر', offline: 'بدون إنترنت', admin: 'إداري' };
const FIELD_AR: Record<string, string> = {
  name_ar: 'الاسم', name_en: 'الاسم بالإنجليزية', code: 'الرمز', category: 'القسم', price_points: 'السعر بالنقاط', price_cash_minor: 'السعر نقداً',
  reward_points: 'نقاط الحضور', reward_cash_minor: 'النقدي مع الركاب', cash_minor: 'المبلغ للرحلة', active: 'متاح',
};

/** A single value as text. Never prints raw objects. */
function text(k: string, v: unknown): string {
  if (v == null || v === '') return '—';
  if (typeof v === 'boolean') return v ? 'نعم' : 'لا';
  if (typeof v === 'number') return k.endsWith('_minor') ? fmtMoney(v) : k.includes('points') ? fmtPoints(v) : fmtNum(v);
  return typeof v === 'object' ? '—' : String(v);
}
const change = (a: ReactNode, b: ReactNode) => <>{a} ← {b}</>;
const UNCHANGED: Row[] = [['التغيير', 'حُفظ بدون تغيير في القيم']];

/** Only the fields that really changed, as "old ← new". */
function changed(d: Record<string, any>): Row[] {
  const before = d.before ?? {}, after = d.after ?? {};
  const rows = Object.keys(FIELD_AR).filter((k) => k in before && k in after && before[k] !== after[k])
    .map((k): Row => [FIELD_AR[k]!, change(text(k, before[k]), text(k, after[k]))]);
  return rows.length ? rows : UNCHANGED;
}

const SETTINGS: { key: string; label: string; unit?: string; offline?: boolean }[] = [
  ...FIELDS,
  { key: 'qrReplayWindowSec', label: 'مدة منع تكرار رمز QR', unit: 'sec' }, { key: 'maxClockSkewSec', label: 'أقصى فرق في ساعة الجهاز', unit: 'sec' },
  { key: 'requirePlatePhotoForCash', label: 'طلب صورة اللوحة عند منح النقدي' }, { key: 'cashPurchasesEnabled', label: 'الشراء النقدي بدون إنترنت', offline: true },
];
function changedSettings(d: Record<string, any>): Row[] {
  const b = d.before ?? {}, a = d.after ?? {};
  const show = (v: unknown, unit = '') => typeof v === 'boolean' ? (v ? 'نعم' : 'لا') : v == null ? '—'
    : unit === 'money' ? fmtMoney(Number(v)) : `${fmtNum(Number(v) / (unit === 'sec60' ? 60 : 1))} ${UNIT[unit] ?? ''}`.trim();
  const rows: Row[] = [];
  if (a.name && a.name !== b.name) rows.push(['اسم الاستراحة', change(b.name ?? '—', a.name)]);
  for (const f of SETTINGS) {
    const x = f.offline ? b.settings?.offline?.[f.key] : b.settings?.[f.key];
    const y = f.offline ? a.settings?.offline?.[f.key] : a.settings?.[f.key];
    if (x !== y) rows.push([f.label, change(show(x, f.unit), show(y, f.unit))]);
  }
  return rows.length ? rows : UNCHANGED;
}

function rowsFor(e: Entry): Row[] {
  const d = e.diff ?? {}, b = e.about, t = e.target;
  const actorRole = ROLE_AR[e.actor_role ?? ''];
  const actor = `${e.actor_name ?? 'النظام'}${actorRole ? ` (${actorRole})` : ''}`;
  const targetRole = t && (t.type ? MEMBER_TYPE_AR[t.type] : ROLE_AR[t.role]);
  const targetName = t?.name || 'حساب لم يكمل التسجيل';
  const target = t ? <>{t.type ? <Link to={`/drivers/${t.id}`}>{targetName}</Link> : targetName}{targetRole ? ` (${targetRole})` : ''}</> : '—';
  const cashier = b.cashier ? `${b.cashier} (كاشير)` : 'الكاشير';
  const ltr = (s?: string | null) => <span className="ltr">{s ?? '—'}</span>;
  const status: Row = d.from && d.to && ['الحالة', change(statusText(d.from), statusText(d.to))];
  const reason: Row = d.reason && ['السبب', d.reason];
  const device: Row = b.device && ['الجهاز', b.device];
  const network: Row = e.ip && ['عنوان الشبكة', ltr(e.ip)];
  const amount: Row = b.amount != null && b.asset && [b.asset === 'EGP' ? 'المبلغ' : 'النقاط', fmtAsset(b.amount, b.asset)];
  const method: Row = b.method && ['الطريقة', METHODS[b.method] ?? b.method];
  const reference: Row = b.reference && ['المرجع', ltr(b.reference)];
  const bankReference: Row = b.bank_reference && ['رقم عملية التحويل', ltr(b.bank_reference)];
  const trip: Row[] = [b.vehicle_class && ['المركبة', b.vehicle_class], b.nationality && ['جنسية الركاب', b.nationality]];
  const transfer = (asset: Asset, n: number): Row[] => [['النوع', asset === 'EGP' ? 'رصيد مالي' : 'نقاط'], ['المقدار', fmtAsset(n, asset)]];

  switch (e.action) {
    case 'ledger.grant': return [['المانح', actor], ['الممنوح', target], ...transfer(d.asset, d.amount), d.note && ['ملاحظة', d.note]];
    case 'ledger.adjustment':
      return [['من قام بالتعديل', actor], ['صاحب الرصيد', target], ['العملية', d.amount < 0 ? 'خصم' : 'إضافة'], ...transfer(d.asset, Math.abs(d.amount)), reason];

    case 'withdrawal.request': case 'withdrawal.cancel':
      return [['من', target], ['إلى', 'الإدارة'], amount, method, reference, 'new_destination' in d && ['وجهة جديدة', d.new_destination ? 'نعم' : 'لا'], status];
    case 'withdrawal.approve': case 'withdrawal.pay': case 'withdrawal.reject':
      return [['من', actor], ['إلى', target], amount, method, reference, e.action === 'withdrawal.pay' && bankReference, status, reason, e.actor_role === 'scanner' && device];
    case 'withdrawal.counter': return [['الكاشير', actor], ['السائق', target], amount, method, reference, bankReference, device];
    case 'withdrawal.pii_read': return [['من اطّلع', actor], ['صاحب الطلب', target], amount, reference, e.actor_role === 'scanner' && device];

    case 'grant_request.create': return [['الكاشير', b.cashier ?? '—'], ['إلى', target], d.direction === 'deduct' && ['النوع', 'خصم من الرصيد'], amount, ['السبب', b.grant_reason ?? '—'], ['الحالة', 'بانتظار موافقة الإدارة'], device];
    case 'grant_request.approve': case 'grant_request.reject':
      return [[e.action.endsWith('approve') ? 'وافق' : 'رفض', actor], ['طلبها', cashier], ['إلى', target], d.direction === 'deduct' && ['النوع', 'خصم من الرصيد'], amount, ['سبب الطلب', b.grant_reason ?? '—'], d.reason && ['سبب الرفض', d.reason], device];

    case 'visit.record':
      return [['من', cashier], ['إلى', target], ['النتيجة', outcomeText(d.outcome)], ...trip, d.points > 0 && ['النقاط', fmtPoints(d.points)], d.cash_minor > 0 && ['النقدي', fmtMoney(d.cash_minor)],
        ['المصدر', SOURCE_AR[d.source] ?? '—'], d.skip_checks && ['اعتمدها', actor], device];

    case 'order.create': case 'order.cancel': case 'order.confirm': case 'order.offline': case 'order.decline': case 'order.sale': {
      const items: Row = !!b.items?.length && ['الأصناف', b.items.map((i) => `${i.name} × ${fmtNum(i.qty)}`).join('، ')];
      const paid = e.action === 'order.confirm' || e.action === 'order.offline' || e.action === 'order.sale';
      const fromDriver = paid || e.action === 'order.decline';
      return [['من', fromDriver ? target : cashier], ['إلى', paid ? 'الاستراحة' : fromDriver ? cashier : target], paid && ['الكاشير', b.cashier ?? '—'], items, amount, paid && b.receipt_no && ['رقم الإيصال', b.receipt_no], device];
    }

    case 'driver.pii_read': return [['من اطّلع', actor], ['صاحب البيانات', target]];
    case 'driver.register': case 'driver.resubmit': return [['من', target], ['إلى', 'الإدارة'], d.plate && ['اللوحة', d.plate]];
    case 'driver.register_by_staff': case 'driver.approve': case 'driver.reject': case 'driver.suspend': case 'driver.reinstate':
      return [['من', actor], ['إلى', target], d.plate && ['اللوحة', d.plate], status, reason];

    case 'driver_device.register': case 'driver_device.first_activate': return [['صاحب الهاتف', target], ['معرّف الهاتف', ltr(b.kid ?? d.kid)]];
    case 'driver_device.approve': case 'driver_device.revoke': return [['من', actor], ['إلى', target], ['معرّف الهاتف', ltr(b.kid)]];

    case 'card.create': case 'card.print': return [['من', actor], ['العدد', fmtNum(d.count)], ['الأرقام', ltr(d.from === d.to ? serialText(d.from) : `${serialText(d.from)} – ${serialText(d.to)}`)], t && ['صاحب الكارت', target]];
    case 'card.link': case 'card.cancel': return [['من', actor], ['صاحب الكارت', target], ['رقم الكارت', ltr(serialText(d.serial))], reason];

    case 'auth.otp_login': return [['الحساب', target], ['حساب جديد', d.new ? 'نعم' : 'لا'], network];
    case 'auth.staff_login': return [['الحساب', target], d.scope === 'mfa_setup' && ['المرحلة', 'إعداد المصادقة الثنائية'], network];
    case 'auth.mfa_enabled': case 'setup.owner_created': return [['الحساب', target], network];
    case 'auth.reset_login': return [['من', 'أمر على الخادم'], ['إلى', target], ['تغيير كلمة المرور', d.password_reset ? 'نعم' : 'لا']];
    case 'staff.create': return [['من', actor], ['إلى', target], d.station && ['النوع', STATION_AR[d.station]]];
    case 'staff.update':
      return [['من', actor], ['إلى', target], d.name && ['الاسم الجديد', d.name], d.status && ['الحالة الجديدة', statusText(d.status)], d.station && ['النوع الجديد', STATION_AR[d.station]], d.password_reset && ['كلمة المرور', 'تم تغييرها']];

    case 'scanner_device.create': case 'scanner_device.bind': return [['من', actor], ['الجهاز', b.device ?? d.name], ['الموظفون', b.staff?.join('، ') || 'لا أحد']];
    case 'scanner_device.revoke': return [['من', actor], device];

    case 'catalog_item.create': case 'vehicle_class.create':
      return Object.keys(FIELD_AR).filter((k) => d[k] != null).map((k): Row => [FIELD_AR[k]!, text(k, d[k])]);
    case 'nationality.create': return [['الجنسية', d.name_ar]];
    case 'nationality.update': return [['الجنسية', b.nationality ?? '—'], ...changed(d)];
    case 'vehicle_rate.create': return [...trip, ['المبلغ للرحلة', fmtMoney(d.cash_minor)]];
    case 'vehicle_rate.update': return [...trip, ...changed(d)];
    case 'catalog_item.update': return [['الصنف', b.item ?? '—'], ...changed(d)];
    case 'vehicle_class.update': return [['المركبة أو المرافق', b.vehicle_class ?? '—'], ...changed(d)];
    case 'settings.update': return changedSettings(d);

    case 'sync.flagged': case 'flagged.approve': case 'flagged.reject': case 'flagged.write_off':
      return [e.action !== 'sync.flagged' && ['من', actor], ['صاحب العملية', target], ['الكاشير', b.cashier ?? '—'],
        ['العملية', b.flag_type === 'PURCHASE' ? `شراء (${b.flag_asset === 'EGP' ? 'نقدي' : 'نقاط'})` : `مكافأة (${outcomeText(b.flag_outcome ?? 'POINTS')})`],
        ...trip, b.flag_reason && ['سبب الإحالة', reasonText(b.flag_reason)], d.note && ['ملاحظة', d.note], device];
    case 'alert.ack': case 'alert.dismiss': return [['من', actor], ['التنبيه', RULES[b.rule ?? ''] ?? b.rule ?? '—'], t && ['يخص', target], amount];
    default:
      return Object.entries(d).filter(([k, v]) => !k.endsWith('_id') && typeof v !== 'object').map(([k, v]): Row => [FIELD_AR[k] ?? k, text(k, v)]);
  }
}

/** Actions whose title reads naturally with the other person's name after it. */
const NAMES_TARGET = /^(ledger|driver\.(pii|approve|reject|suspend|reinstate|register_by)|driver_device\.(approve|revoke)|staff|auth\.reset|withdrawal\.(approve|pay|reject|counter)|grant_request|visit|order\.(create|cancel|offline|sale))/;

const auditIcon = (action: string) => {
  if (action === 'ledger.grant' || action.startsWith('grant_request')) return <Gift {...ic} />;
  if (action.startsWith('visit')) return <Car {...ic} />;
  if (action.startsWith('order')) return <ShoppingBag {...ic} />;
  if (action.startsWith('withdrawal')) return <Banknote {...ic} />;
  if (action.startsWith('card.')) return <CreditCard {...ic} />;
  if (action.startsWith('settings')) return <Settings2 {...ic} />;
  if (action.includes('device')) return <MonitorSmartphone {...ic} />;
  if (action.startsWith('auth')) return <ShieldCheck {...ic} />;
  if (action.startsWith('sync') || action.startsWith('flagged')) return <WifiOff {...ic} />;
  return <Cog {...ic} />;
};

export function Audit() {
  const [items, setItems] = useState<Entry[]>([]);
  const [cursor, setCursor] = useState<number | null>(null);
  const [type, setType] = useState('');
  const filter = type.startsWith('ledger.') ? `action=${type}` : type ? `entity_type=${type}` : '';
  const first = useLoad(async () => {
    const r = await api.get(`/v1/admin/audit-logs?${filter}`);
    setItems(r.items); setCursor(r.next_cursor); return r;
  }, [type]);
  const more = async () => {
    const r = await api.get(`/v1/admin/audit-logs?cursor=${cursor}&${filter}`);
    setItems((x) => [...x, ...r.items]); setCursor(r.next_cursor);
  };
  return (
    <div className="stack">
      <PageHead title="سجل التدقيق" sub="كل إجراء: من قام به، ولمن، وكم، ومتى. لا يمكن تعديل هذا السجل أو حذفه.">
        <Field label="القسم"><select value={type} onChange={(e) => setType(e.target.value)}>
          <option value="">الكل</option>
          <option value="ledger.grant">منح النقاط والرصيد</option>
          <option value="ledger.adjustment">التعديل اليدوي للرصيد</option>
          {Object.entries(ENTITY_AR).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select></Field>
      </PageHead>
      <ErrorBox error={first.error} />
      <div className="card">
        {first.loading && !items.length ? <Spinner /> : !items.length ? <Empty icon={<ScrollText {...ic} />}>لا توجد سجلات</Empty> : (
          <ul className="timeline">{items.map((e) => {
            const red = /reject|revoke|card.cancel|suspend|adjustment|write_off|flagged|pii_read/.test(e.action);
            const rows = [...rowsFor(e), e.diff?.card_serial && ['بالكارت المطبوع رقم', serialText(e.diff.card_serial)]].filter((r): r is [string, ReactNode] => Array.isArray(r));
            return (
              <li key={e.id}>
                <span className={`t-ic ${red ? 'red' : ''}`}>{auditIcon(e.action)}</span>
                <div className="t-body">
                  <div className="t-title">{e.actor_name || (e.actor_role === 'driver' ? 'مستخدم جديد' : 'النظام')} <span style={{ fontWeight: 600 }}>{ACTION_AR[e.action] ?? e.action}</span>{e.target?.name && NAMES_TARGET.test(e.action) ? ` ${e.target.name}` : ''}</div>
                  <div className="t-meta">{fmtDateTime(e.at)} · {ENTITY_AR[e.entity_type] ?? e.entity_type}</div>
                  <div className="t-diff">{rows.map(([k, v]) => <span key={k}>{k}: <b>{v}</b></span>)}</div>
                </div>
              </li>
            );
          })}</ul>
        )}
        {cursor && <div className="pager"><button className="btn ghost" onClick={more}>عرض المزيد</button></div>}
      </div>
    </div>
  );
}
