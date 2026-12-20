import { useState } from 'react';
import { ArrowDownToLine, ArrowLeftRight, ArrowUpFromLine, Banknote, Check, ClipboardCheck, ClipboardList, FilePlus2, PackageOpen, Pencil, Scale, Wallet } from 'lucide-react';
import {
  ActionButton, Badge, Empty, ErrorBox, Field, fmtDateTime, fmtMoney, fmtNum, ic, latinNumber, Notice, Spinner, toast, toMinor, useLive, useLoad, useOnline, uuidv7,
} from '@tf/web-common';
import { api } from '../lib/session';

type Kind = 'cash_in' | 'cash_out' | 'stock_in' | 'stock_count' | 'shift_in';
const KIND_AR: Record<Kind, string> = {
  cash_in: 'استلام نقدية من الإدارة', cash_out: 'تسليم نقدية للإدارة', stock_in: 'استلام خامات من الإدارة',
  stock_count: 'ما تركته (تسليم الوردية)', shift_in: 'ما استلمته (استلام الوردية)',
};

interface Line { material_id: string; name_ar: string; measure: 'weight' | 'count'; unit_ar: string; qty: number }
export interface StaffReport {
  id: string; ref: number; kind: Kind; amount_minor: number | null; note: string | null; status: string; created_at: string;
  decided_at: string | null; decision_note: string | null; decided_by_name: string | null; lines: Line[];
  auto_approved?: boolean; mismatch?: boolean | null;
  handover?: { id: string; ref: number; scanner_name: string; created_at: string; lines: Line[] } | null;
  received_by?: { ref: number; scanner_name: string; created_at: string; mismatch: boolean } | null;
  scanner_name?: string;
}
export type Handover = StaffReport & { scanner_name: string };
interface Cash { received_minor: number; returned_minor: number; paid_cash_minor: number; balance_minor: number; pending_in_minor: number; pending_out_minor: number }
interface Movement { at: string; kind: 'cash_in' | 'cash_out' | 'paid_cash'; ref: string; delta_minor: number; balance_minor: number; driver_name?: string; note?: string }
interface Material { id: string; name_ar: string; measure: 'weight' | 'count'; unit_ar: string; last_count: { qty: number; at: string } | null }
type Form = { station: 'gate'; cash: Cash; movements: Movement[] } | { station: 'food' | 'drinks'; materials: Material[]; handover: Handover | null };

export const qtyText = (q: number, measure: string, unit: string) => (measure === 'weight' ? `${fmtNum(q)} كجم` : `${fmtNum(q)} ${unit}`);
const MOVE_AR = { cash_in: 'استلام من الإدارة', cash_out: 'تسليم للإدارة', paid_cash: 'سحب نقدي لسائق' } as const;

/**
 * What the cashier received, separate from scanning: cash from the administration (gate) or materials (food and drinks),
 * and counts of what is left. Every report waits for the administration; nothing is edited afterwards. Online only.
 */
export function Reports() {
  const online = useOnline();
  const form = useLoad(() => api.get<Form>('/v1/scanner/reports/form'), []);
  const mine = useLoad(() => api.get<StaffReport[]>('/v1/scanner/reports'), []);
  const reload = () => { void form.reload(); void mine.reload(); };
  useLive(api.live, ['my_reports', 'withdrawals', 'config', 'handover'], reload);

  if (!online) return <Notice kind="warn">التقارير تحتاج اتصالاً بالإنترنت.</Notice>;
  if (form.error) return <ErrorBox error={form.error} />;
  if (!form.data) return <Spinner />;
  return (
    <div className="stack">
      {form.data.station === 'gate'
        ? <CashForm cash={form.data.cash} movements={form.data.movements} onSent={reload} />
        : <StockForm key={form.data.handover?.id ?? 'none'} materials={form.data.materials} handover={form.data.handover} onSent={reload} />}
      <MyReports list={mine.data} error={mine.error} />
    </div>
  );
}

function CashForm({ cash, movements, onSent }: { cash: Cash; movements: Movement[]; onSent: () => void }) {
  const [kind, setKind] = useState<'cash_in' | 'cash_out'>('cash_in');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [key, setKey] = useState(uuidv7); // a lost answer sent again is recorded once
  const [error, setError] = useState<unknown>();
  const n = latinNumber(amount);
  const value = /^\d+(\.\d{1,2})?$/.test(n) ? toMinor(n) : 0;
  const canReturn = Math.max(0, cash.balance_minor - cash.pending_out_minor);

  const send = async () => {
    setError(undefined);
    try {
      await api.post('/v1/scanner/reports', { client_key: key, kind, amount_minor: value, ...(note.trim() ? { note: note.trim() } : {}) });
      toast('أُرسل التقرير للإدارة. يُحسب بعد موافقتها');
      setAmount(''); setNote(''); setKey(uuidv7()); onSent();
    } catch (e) { setError(e); }
  };

  return <>
    <div className="card stack">
      <div className="card-head"><h2><Wallet {...ic} />النقدية التي معك</h2></div>
      <div className="big-number" data-testid="cash-balance">{fmtMoney(cash.balance_minor)}</div>
      <dl className="kv">
        <dt>استلمت من الإدارة</dt><dd>{fmtMoney(cash.received_minor)}</dd>
        <dt>سلّمت للإدارة</dt><dd>{fmtMoney(cash.returned_minor)}</dd>
        <dt>صرفت للسائقين نقداً</dt><dd>{fmtMoney(cash.paid_cash_minor)}</dd>
      </dl>
      {(cash.pending_in_minor > 0 || cash.pending_out_minor > 0) && <Notice>
        بانتظار موافقة الإدارة: {cash.pending_in_minor > 0 && <>استلام {fmtMoney(cash.pending_in_minor)} </>}{cash.pending_out_minor > 0 && <>تسليم {fmtMoney(cash.pending_out_minor)}</>}
      </Notice>}
    </div>

    <div className="card stack">
      <div className="card-head"><h2><Banknote {...ic} />تقرير نقدية جديد</h2></div>
      <div className="seg" role="group" aria-label="نوع التقرير">
        <button className={kind === 'cash_in' ? 'on' : ''} onClick={() => setKind('cash_in')}><ArrowDownToLine {...ic} />استلمت من الإدارة</button>
        <button className={kind === 'cash_out' ? 'on' : ''} onClick={() => setKind('cash_out')}><ArrowUpFromLine {...ic} />سلّمت للإدارة</button>
      </div>
      <Field label="المبلغ (ج.م)" hint={kind === 'cash_out' ? `أقصى ما يمكن تسليمه الآن: ${fmtMoney(canReturn)}` : undefined}>
        <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0" />
      </Field>
      <Field label="ملاحظة (اختياري)"><input value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} placeholder="مثلاً: عهدة وردية الصباح" /></Field>
      <ErrorBox error={error} />
      <ActionButton className="btn huge" disabled={!value || (kind === 'cash_out' && value > canReturn)} onClick={send}
        confirm={`${KIND_AR[kind]}: ${value ? fmtMoney(value) : ''}؟`} confirmBody="يُرسل للإدارة للمراجعة، ولا يمكن تعديله بعد الإرسال.">
        إرسال للمراجعة
      </ActionButton>
    </div>

    <div className="card">
      <div className="card-head"><h2><ClipboardList {...ic} />آخر الحركات</h2></div>
      {movements.length === 0 ? <Empty>لا توجد حركات بعد</Empty> : (
        <ul className="list">
          {movements.map((m) => (
            <li key={`${m.kind}-${m.ref}`}>
              <span className={`li-ic ${m.delta_minor > 0 ? 'pos' : 'neg'}`}>{m.delta_minor > 0 ? <ArrowDownToLine {...ic} /> : <ArrowUpFromLine {...ic} />}</span>
              <div style={{ flex: 1 }}>
                <div className="li-title">{MOVE_AR[m.kind]}{m.driver_name ? `: ${m.driver_name}` : ''}</div>
                <div className="li-sub">{fmtDateTime(m.at)} · رقم {m.ref}{m.note ? ` · ${m.note}` : ''}</div>
              </div>
              <div style={{ textAlign: 'left' }}>
                <b className="ltr">{m.delta_minor > 0 ? '+' : '−'}{fmtMoney(Math.abs(m.delta_minor))}</b>
                <div className="li-sub">الرصيد {fmtMoney(m.balance_minor)}</div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  </>;
}

type StockKind = 'shift_in' | 'stock_count' | 'stock_in';
const STOCK_TABS: [StockKind, string, typeof Scale][] = [
  ['shift_in', 'استلام الوردية', ArrowDownToLine], ['stock_count', 'تسليم الوردية', ArrowUpFromLine], ['stock_in', 'خامات من الإدارة', PackageOpen],
];
const HINT: Record<StockKind, string> = {
  shift_in: 'اكتب الموجود فعلاً من كل صنف وقت استلامك، حتى لو كان صفراً.',
  stock_count: 'آخر الوردية: اكتب ما تتركه من كل صنف، حتى لو كان صفراً. يستلمه الكاشير التالي.',
  stock_in: 'اكتب ما استلمته من الإدارة فقط، واترك الباقي فارغاً. الوزن بالكيلو (مثلاً 0.5 = نصف كيلو).',
};

/**
 * Food and drinks counters. Start of a shift: receive what the previous cashier left (accept it, correct it, or count anew).
 * End of a shift: count what is left for the next one. Any time: materials received from the administration.
 */
function StockForm({ materials, handover, onSent }: { materials: Material[]; handover: Handover | null; onSent: () => void }) {
  const [kind, setKind] = useState<StockKind>('shift_in');
  // Receiving a handover: choose first, then correct it or count from scratch.
  const [mode, setMode] = useState<'choose' | 'edit' | 'new'>('choose');
  const [qty, setQty] = useState<Record<string, string>>({});
  const [note, setNote] = useState('');
  const [key, setKey] = useState(uuidv7);
  const [error, setError] = useState<unknown>();
  if (!materials.length) return <Notice kind="warn">لم تضع الإدارة قائمة احتياجات هذا المكان بعد (السكر، البن، العيش...). تضيفها من «تقارير الكاشيرات» ← «قائمة احتياجات الكاشير».</Notice>;

  const left = (id: string) => handover?.lines.find((l) => l.material_id === id)?.qty;
  const parse = (m: Material) => {
    const s = latinNumber(qty[m.id] ?? '').trim();
    if (!s) return null;
    const ok = m.measure === 'weight' ? /^\d+(\.\d{1,3})?$/.test(s) : /^\d+$/.test(s);
    return ok ? Number(s) : NaN;
  };
  const full = kind !== 'stock_in';
  const values = materials.map((m) => ({ m, v: parse(m) }));
  const bad = values.filter((x) => Number.isNaN(x.v));
  const lines = values.filter((x) => x.v !== null && !Number.isNaN(x.v) && (full || x.v! > 0));
  const missing = full ? values.filter((x) => x.v === null) : [];
  const ready = !bad.length && lines.length > 0 && !missing.length;
  const receiving = kind === 'shift_in' && !!handover;
  const differs = receiving ? lines.filter((x) => Math.round(x.v! * 1000) !== Math.round((left(x.m.id) ?? 0) * 1000)) : [];

  const post = async (body: object) => {
    setError(undefined);
    try {
      const r = await api.post<StaffReport>('/v1/scanner/reports', { client_key: key, kind, ...body, ...(note.trim() ? { note: note.trim() } : {}) });
      toast(r.kind === 'shift_in' && r.status === 'approved' ? 'تم استلام الوردية، والكميات مطابقة'
        : r.mismatch ? 'تم الاستلام. يوجد فرق عن التسليم، وأُبلغت الإدارة'
        : r.kind === 'stock_count' ? 'تم التسليم. يستلمه الكاشير التالي' : 'أُرسل التقرير للإدارة');
      setQty({}); setNote(''); setKey(uuidv7()); setMode('choose'); onSent();
    } catch (e) { setError(e); }
  };
  const send = () => post({ lines: lines.map((x) => ({ material_id: x.m.id, qty: x.v })), ...(receiving ? { handover_id: handover!.id } : {}) });
  const switchTo = (k: StockKind) => { setKind(k); setQty({}); setKey(uuidv7()); setError(undefined); setMode('choose'); };
  const startEdit = () => {
    setQty(Object.fromEntries(materials.map((m) => [m.id, left(m.id) !== undefined ? String(left(m.id)) : ''])));
    setMode('edit'); setKey(uuidv7());
  };

  return (
    <div className="card stack">
      <div className="card-head"><h2><ArrowLeftRight {...ic} />تقرير الخامات</h2></div>
      <div className="seg" role="group" aria-label="نوع التقرير">
        {STOCK_TABS.map(([k, label, Icon]) => <button key={k} className={kind === k ? 'on' : ''} onClick={() => switchTo(k)}><Icon {...ic} />{label}</button>)}
      </div>

      {receiving && (
        <div className="stack" data-testid="handover" style={{ gap: 8 }}>
          <Notice kind="info">
            ترك <b>{handover!.scanner_name}</b> هذه الكميات · {fmtDateTime(handover!.created_at)} · تسليم رقم {handover!.ref}
          </Notice>
          <ul className="list">
            {handover!.lines.map((l) => <li key={l.material_id}><span className="grow">{l.name_ar}</span><b>{qtyText(l.qty, l.measure, l.unit_ar)}</b></li>)}
          </ul>
          {mode === 'choose' && <>
            <ErrorBox error={error} />
            <ActionButton className="btn huge brand" onClick={() => post({ handover_id: handover!.id, lines: handover!.lines.map((l) => ({ material_id: l.material_id, qty: l.qty })) })}
              confirm="استلمت نفس الكميات؟" confirmBody="تأكد أنك عددت ووزنت كل صنف بنفسك. يُعتمد الاستلام فوراً.">
              <Check {...ic} />موافق، استلمت نفس الكميات
            </ActionButton>
            <div className="row" style={{ gap: 8 }}>
              <button className="btn secondary grow" onClick={startEdit}><Pencil {...ic} />تعديل عليه</button>
              <button className="btn ghost grow" onClick={() => { setQty({}); setMode('new'); setKey(uuidv7()); }}><FilePlus2 {...ic} />جرد جديد</button>
            </div>
          </>}
        </div>
      )}
      {kind === 'shift_in' && !handover && <Notice>لا يوجد تسليم من كاشير قبلك. اكتب ما استلمته، ويُرسل للإدارة للمراجعة.</Notice>}

      {!(receiving && mode === 'choose') && <>
        <p className="muted small" style={{ margin: 0 }}>{HINT[kind]}</p>
        <div className="stack">
          {materials.map((m) => {
            const v = parse(m);
            const was = receiving ? left(m.id) ?? 0 : undefined;
            const off = was !== undefined && v !== null && !Number.isNaN(v) && Math.round(v * 1000) !== Math.round(was * 1000);
            return (
              <label key={m.id} className="field">
                <span>{m.name_ar} <span className="muted small">({m.measure === 'weight' ? 'كجم' : m.unit_ar})</span></span>
                <input inputMode={m.measure === 'weight' ? 'decimal' : 'numeric'} value={qty[m.id] ?? ''} aria-invalid={Number.isNaN(v)}
                  onChange={(e) => setQty({ ...qty, [m.id]: e.target.value })} placeholder={full ? 'الموجود الآن' : '0'} />
                {off && <small style={{ color: 'var(--warn)', fontWeight: 700 }}>التسليم كان {qtyText(was!, m.measure, m.unit_ar)}</small>}
                {kind === 'stock_count' && m.last_count && <small className="muted">آخر جرد معتمد: {qtyText(m.last_count.qty, m.measure, m.unit_ar)} · {fmtDateTime(m.last_count.at)}</small>}
                {Number.isNaN(v) && <small className="err">{m.measure === 'weight' ? 'رقم بالكيلو، حتى 3 أرقام بعد العلامة' : 'رقم صحيح بدون كسور'}</small>}
              </label>
            );
          })}
        </div>
        <Field label="ملاحظة (اختياري)"><input value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} /></Field>
        {missing.length > 0 && lines.length > 0 && <Notice kind="warn">اكتب كل الأصناف. باقي: {missing.map((x) => x.m.name_ar).join('، ')}</Notice>}
        {differs.length > 0 && <Notice kind="warn">يوجد فرق عن التسليم في: {differs.map((x) => x.m.name_ar).join('، ')}. سيصل للإدارة إشعار بعدم المطابقة.</Notice>}
        <ErrorBox error={error} />
        <ActionButton className="btn huge" disabled={!ready} onClick={send}
          confirm={`${KIND_AR[kind]}؟`} confirmBody={<ul className="plain">{lines.map((x) => <li key={x.m.id}>{x.m.name_ar}: <b>{qtyText(x.v!, x.m.measure, x.m.unit_ar)}</b></li>)}</ul>}>
          {kind === 'stock_count' ? 'تسليم الوردية' : kind === 'shift_in' ? 'تأكيد الاستلام' : 'إرسال للمراجعة'}
        </ActionButton>
        {receiving && <button className="btn ghost block" onClick={() => { setMode('choose'); setQty({}); }}>رجوع</button>}
      </>}
    </div>
  );
}

function MyReports({ list, error }: { list?: StaffReport[]; error?: unknown }) {
  return (
    <div className="card">
      <div className="card-head"><h2><ClipboardCheck {...ic} />تقاريري</h2></div>
      <ErrorBox error={error} />
      {!list ? <Spinner /> : list.length === 0 ? <Empty>لم ترسل تقارير بعد</Empty> : (
        <ul className="list" data-testid="my-reports">
          {list.map((r) => (
            <li key={r.id}>
              <div style={{ flex: 1 }}>
                <div className="li-title">{KIND_AR[r.kind]} <span className="muted small">رقم {r.ref}</span></div>
                <div className="li-sub">
                  {r.amount_minor ? fmtMoney(r.amount_minor) : r.lines.map((l) => `${l.name_ar} ${qtyText(l.qty, l.measure, l.unit_ar)}`).join('، ')}
                </div>
                <div className="li-sub">{fmtDateTime(r.created_at)}{r.note ? ` · ${r.note}` : ''}</div>
                {r.kind === 'shift_in' && r.handover && <div className="li-sub">من {r.handover.scanner_name} (تسليم رقم {r.handover.ref}){r.mismatch ? ' · يوجد فرق في الكميات' : ' · مطابق'}</div>}
                {r.kind === 'stock_count' && (r.received_by
                  ? <div className="li-sub">استلمه {r.received_by.scanner_name}{r.received_by.mismatch ? ' بفرق في الكميات' : ' مطابقاً'}</div>
                  : r.status === 'pending' && <div className="li-sub">بانتظار استلام الكاشير التالي</div>)}
                {r.decision_note && <div className="li-sub">{r.status === 'rejected' ? 'سبب الرفض' : r.auto_approved ? 'تلقائي' : 'ملاحظة الإدارة'}: {r.decision_note}</div>}
              </div>
              <Badge status={r.status} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
