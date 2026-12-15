import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Banknote, ChevronLeft } from 'lucide-react';
import { ActionButton, Badge, statusText as statusAr, Empty, ErrorBox, Field, fmtDateTime, fmtMoney, ic, Notice, Spinner, toast, useLive, useLoad, useOnline, useRealtime, WITHDRAWAL_METHODS } from '@tf/web-common';
import { api } from '../lib/session';

interface W {
  id: string; driver_name: string; amount_minor: number; method: string; destination: string; new_destination: boolean;
  status: string; reference: string; bank_reference: string | null; processed_by_name: string | null; created_at: string;
}
const TABS = [['pending', 'بانتظار الموافقة'], ['approved', 'جاهز للدفع'], ['paid', 'مدفوع']] as const;

/** Approve → pay → confirm, or reject. Online only; the server records the cashier and device on every step. */
export function Withdrawals({ onChange }: { onChange: () => void }) {
  const online = useOnline();
  const [status, setStatus] = useState<string>('pending');
  const list = useLoad(() => api.get<W[]>(`/v1/scanner/withdrawals?status=${status}`), [status]);
  useLive(api.live, ['withdrawals'], list.reload);
  const [open, setOpen] = useState<W | null>(null);
  const acting = useRef(false);
  // Someone else (another cashier or the administration) handled the request shown here.
  useRealtime(api.live, {
    live: async (d: { topic: string; id?: string }) => {
      if (d.topic !== 'withdrawals' || d.id !== open?.id || acting.current) return;
      const w = await api.get<W>(`/v1/scanner/withdrawals/${d.id}`).catch(() => null);
      if (w && w.status !== open?.status && !acting.current) { setOpen(w); toast(`تغيرت حالة الطلب إلى «${statusAr(w.status)}» بواسطة ${w.processed_by_name ?? 'شخص آخر'}`, 'error'); }
    },
  }, !!open);
  const [bankRef, setBankRef] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<unknown>();

  const show = async (id: string) => {
    setError(undefined);
    try { setOpen(await api.get(`/v1/scanner/withdrawals/${id}`)); setBankRef(''); setReason(''); } catch (e) { setError(e); }
  };
  const act = async (path: 'approve' | 'paid' | 'reject', body: object = {}) => {
    acting.current = true;
    const w = await api.post<W>(`/v1/scanner/withdrawals/${open!.id}/${path}`, body).finally(() => { setTimeout(() => { acting.current = false; }, 1500); });
    toast(path === 'approve' ? 'تمت الموافقة. سلّم المبلغ ثم أكّد الدفع' : path === 'paid' ? 'تم تسجيل الدفع باسمك' : 'تم رفض الطلب وإرجاع المبلغ');
    setOpen(path === 'approve' ? w : null); onChange(); await list.reload();
  };

  if (!online) return <Notice kind="warn">طلبات السحب تحتاج اتصالاً بالإنترنت.</Notice>;
  if (open) {
    const cash = open.method === 'cash';
    return (
      <div className="card stack">
        <div className="card-head"><h2><Banknote {...ic} />سحب: {open.driver_name}</h2></div>
        <dl className="kv">
          <dt>المبلغ</dt><dd><b>{fmtMoney(open.amount_minor)}</b></dd>
          <dt>الطريقة</dt><dd>{WITHDRAWAL_METHODS[open.method] ?? open.method}</dd>
          <dt>{cash ? 'ملاحظة' : 'الحساب أو المحفظة'}</dt><dd className="ltr">{open.destination}</dd>
          <dt>المرجع</dt><dd className="ltr">{open.reference}</dd>
          <dt>الحالة</dt><dd><Badge status={open.status} /></dd>
        </dl>
        {open.status === 'pending' && <>
          {open.new_destination && <Notice kind="warn">وجهة جديدة لم يُدفع إليها من قبل. لا يمكن الموافقة إلا بعد انتهاء فترة الأمان.</Notice>}
          <ActionButton className="btn huge" onClick={() => act('approve')}>موافقة</ActionButton>
        </>}
        {open.status === 'approved' && <>
          <Notice>{cash ? 'سلّم المبلغ للسائق نقداً، ثم أكّد هنا.' : 'حوّل المبلغ إلى الحساب أعلاه، ثم أكّد هنا.'}</Notice>
          {!cash && <Field label="رقم عملية البنك أو إنستاباي (اختياري)"><input className="ltr" maxLength={100} value={bankRef} onChange={(e) => setBankRef(e.target.value)} /></Field>}
          <ActionButton className="btn huge" confirm={`تأكيد دفع ${fmtMoney(open.amount_minor)} إلى ${open.driver_name}؟`} confirmBody="سيُسجَّل الدفع باسمك، ولا يمكن التراجع."
            onClick={() => act('paid', bankRef.trim() ? { bank_reference: bankRef.trim() } : {})}>{cash ? 'تم تسليم المبلغ' : 'تم التحويل'}</ActionButton>
        </>}
        <Field label="سبب الرفض"><input value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
        <ActionButton className="btn danger block" disabled={!reason.trim()} confirm="رفض الطلب وإرجاع المبلغ للسائق؟" onClick={() => act('reject', { reason: reason.trim() })}>رفض وإرجاع المبلغ</ActionButton>
        <button className="btn ghost block" onClick={() => { setOpen(null); void list.reload(); }}>رجوع</button>
      </div>
    );
  }
  return (
    <div className="stack">
    <Link className="btn huge brand" to="/cash-out"><Banknote {...ic} />سحب مال لسائق (مسح الرمز)</Link>
    <div className="card">
      <div className="card-head"><h2><Banknote {...ic} />السحوبات والطلبات</h2></div>
      <div className="seg" style={{ display: 'flex', marginBottom: '1rem' }}>
        {TABS.map(([k, v]) => <button key={k} type="button" style={{ flex: 1 }} className={status === k ? 'on' : ''} onClick={() => setStatus(k)}>{v}</button>)}
      </div>
      <ErrorBox error={error ?? list.error} />
      {list.loading && !list.data ? <Spinner /> : !list.data?.length ? <Empty>لا توجد طلبات</Empty> : (
        <ul className="list">{list.data.map((w) => (
          <li key={w.id}>
            <div className="grow"><div className="li-title">{w.driver_name} · {fmtMoney(w.amount_minor)}</div>
              <div className="li-sub">{WITHDRAWAL_METHODS[w.method] ?? w.method} · {fmtDateTime(w.created_at)}{w.status === 'paid' && w.processed_by_name ? ` · دفعه ${w.processed_by_name}` : ''}</div></div>
            {w.status !== 'paid' && <button className="btn small" onClick={() => show(w.id)}>فتح<ChevronLeft {...ic} /></button>}
          </li>
        ))}</ul>
      )}
    </div>
    </div>
  );
}
