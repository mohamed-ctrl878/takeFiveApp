import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ShieldCheck } from 'lucide-react';
import { ActionButton, askText, Badge, Empty, ErrorBox, Field, fmtAsset, fmtDateTime, fmtMoney, ic, Notice, outcomeText, PageHead, reasonText, Spinner, statusText, toast, useLive, useLoad, useRealtime, WITHDRAWAL_METHODS } from '@tf/web-common';
import { api } from '../lib';

export function DeviceApprovals() {
  const list = useLoad(() => api.get('/v1/admin/driver-devices?status=pending'));
  useLive(api.live, ['devices'], list.reload);
  const rows = (list.data ?? []).filter((d: any) => d.verification_status === 'approved');
  return (
    <div>
      <PageHead title="هواتف السائقين" sub="سائق مفعّل سجّل هاتفاً جديداً بعد التحقق برمز. الموافقة تُلغي هاتفه القديم، فتأكد من هويته أولاً." />
      <ErrorBox error={list.error} />
      {list.loading && !list.data ? <Spinner /> : !rows.length ? <Empty /> : (
        <div className="table-wrap"><table>
          <thead><tr><th>السائق</th><th>معرّف الجهاز</th><th>تاريخ التسجيل</th><th /></tr></thead>
          <tbody>{rows.map((d: any) => (
            <tr key={d.id}>
              <td><Link to={`/drivers/${d.driver_id}`}>{d.driver_name}</Link></td><td className="ltr">{d.kid}</td><td>{fmtDateTime(d.registered_at)}</td>
              <td className="row">
                <ActionButton className="btn small" onClick={async () => { await api.post(`/v1/admin/driver-devices/${d.id}/approve`); await list.reload(); }}>موافقة</ActionButton>
                <ActionButton className="btn small danger" onClick={async () => { await api.post(`/v1/admin/driver-devices/${d.id}/revoke`); await list.reload(); }}>رفض</ActionButton>
              </td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </div>
  );
}

export const METHODS = WITHDRAWAL_METHODS;

/** FR-14: approve → pay outside the platform → mark paid (the reference is automatic); or reject (funds return). */
export function Withdrawals() {
  const [status, setStatus] = useState('pending');
  const list = useLoad(() => api.get(`/v1/admin/withdrawals${status !== 'all' ? `?status=${status}` : ''}`), [status]);
  useLive(api.live, ['withdrawals'], list.reload);
  const [open, setOpen] = useState<any>(null);
  const [reason, setReason] = useState('');
  const [bankRef, setBankRef] = useState('');
  const acting = useRef(false);
  // A cashier (or another admin) handled the request open here: show its new state.
  useRealtime(api.live, {
    live: async (d: { topic: string; id?: string }) => {
      if (d.topic !== 'withdrawals' || d.id !== open?.id || acting.current) return;
      const w = await api.get(`/v1/admin/withdrawals/${d.id}`).catch(() => null);
      if (w && w.status !== open?.status && !acting.current) { setOpen(w); toast(`تغيرت حالة الطلب إلى «${statusText(w.status)}» بواسطة ${w.processed_by_name ?? 'شخص آخر'}`, 'error'); }
    },
  }, !!open);
  const reveal = async (id: string) => { setOpen(await api.get(`/v1/admin/withdrawals/${id}`)); setReason(''); setBankRef(''); };
  const act = async (path: string, body: object) => {
    acting.current = true;
    try { await api.post(`/v1/admin/withdrawals/${open.id}/${path}`, body); } finally { setTimeout(() => { acting.current = false; }, 1500); }
    setOpen(null); await list.reload();
    toast(path === 'approve' ? 'تمت الموافقة على الطلب' : path === 'paid' ? `تم تسجيل التحويل برقم ${open.reference} وإشعار السائق` : 'تم رفض الطلب وإرجاع المبلغ');
  };
  return (
    <div>
      <PageHead title="طلبات السحب" sub="وافق على الطلب، حوّل المبلغ خارج النظام، ثم اضغط «تم التحويل». موظف الإكرامية يستطيع تنفيذ نفس الخطوات من تطبيقه، وكل خطوة مسجّلة باسم من قام بها" />
      <div className="toolbar">
        <Field label="الحالة"><select value={status} onChange={(e) => setStatus(e.target.value)}>
          {['pending', 'approved', 'paid', 'rejected', 'cancelled', 'all'].map((s) => <option key={s} value={s}>{s === 'all' ? 'الكل' : statusText(s)}</option>)}
        </select></Field>
      </div>
      <ErrorBox error={list.error} />
      {list.loading && !list.data ? <Spinner /> : !list.data?.length ? <Empty /> : (
        <div className="table-wrap"><table>
          <thead><tr><th>المرجع</th><th>السائق</th><th className="num">المبلغ</th><th>الطريقة</th><th>الوجهة</th><th>الحالة</th><th>آخر من عالجه</th><th>التاريخ</th><th /></tr></thead>
          <tbody>{list.data.map((w: any) => (
            <tr key={w.id}>
              <td className="ltr"><b>{w.reference}</b>{w.bank_reference && <div className="muted small">{w.bank_reference}</div>}</td>
              <td><Link to={`/drivers/${w.driver_id}`}>{w.driver_name}</Link></td><td className="num">{fmtMoney(w.amount_minor)}</td><td>{METHODS[w.method] ?? w.method}</td>
              <td className="ltr">{w.destination}{w.new_destination && <span className="badge s-pending" style={{ marginInlineStart: 6 }}>وجهة جديدة</span>}</td>
              <td><Badge status={w.status} /></td><td>{w.processed_by_name ?? '—'}</td><td>{fmtDateTime(w.created_at)}</td>
              <td>{(w.status === 'pending' || w.status === 'approved') && <button className="btn small" onClick={() => reveal(w.id)}>معالجة</button>}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      {open && (
        <div className="modal-back" onClick={(e) => { if (e.target === e.currentTarget) setOpen(null); }}>
          <div className="modal stack">
            <h2>طلب سحب: {open.driver_name}</h2>
            <dl className="kv">
              <dt>رقم المرجع</dt><dd className="ltr"><b>{open.reference}</b></dd>
              <dt>المبلغ</dt><dd>{fmtMoney(open.amount_minor)}</dd>
              <dt>الطريقة</dt><dd>{METHODS[open.method] ?? open.method}</dd>
              <dt>الوجهة</dt><dd className="ltr">{open.destination}</dd>
              <dt>الحالة</dt><dd><Badge status={open.status} /></dd>
            </dl>
            {open.status === 'pending' && open.new_destination && <Notice kind="warn">وجهة لم يُحوَّل إليها من قبل. لا يمكن الموافقة إلا بعد انتهاء فترة الأمان.</Notice>}
            {open.status === 'pending' && <ActionButton onClick={() => act('approve', {})}>موافقة</ActionButton>}
            {open.status === 'approved' && (
              <>
                <p className="muted small">حوّل المبلغ خارج النظام أولاً، ثم أكّد هنا. رقم المرجع تلقائي ولا يتكرر.</p>
                <Field label="رقم عملية البنك أو إنستاباي (اختياري)" hint="يُحفظ كإثبات ويظهر للسائق، ولا يمكن تعديله بعد التأكيد"><input className="ltr" maxLength={100} value={bankRef} onChange={(e) => setBankRef(e.target.value)} /></Field>
                <ActionButton confirm={`تأكيد تحويل ${fmtMoney(open.amount_minor)} إلى ${open.driver_name}؟`} confirmBody={`المرجع: ${open.reference}.${bankRef.trim() ? ` رقم عملية التحويل: ${bankRef.trim()}.` : ''} أكّد فقط بعد أن يتم التحويل فعلاً، فلا يمكن التراجع.`} onClick={() => act('paid', bankRef.trim() ? { bank_reference: bankRef.trim() } : {})}>تم التحويل</ActionButton>
              </>
            )}
            <Field label="سبب الرفض"><input value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
            <ActionButton className="btn danger" disabled={!reason.trim()} confirm="رفض الطلب وإرجاع المبلغ للسائق؟" onClick={() => act('reject', { reason })}>رفض وإرجاع المبلغ</ActionButton>
            <button className="btn ghost" onClick={() => setOpen(null)}>إغلاق</button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Points or cash a cashier asked to add by hand: the balance changes only on approval here. */
export function GrantRequests() {
  const [status, setStatus] = useState('pending');
  const list = useLoad(() => api.get(`/v1/admin/grant-requests${status !== 'all' ? `?status=${status}` : ''}`), [status]);
  useLive(api.live, ['grant_requests'], list.reload);
  const approve = async (g: any) => { await api.post(`/v1/admin/grant-requests/${g.id}/approve`, {}); toast(g.direction === 'deduct' ? 'تمت الموافقة وخصم الرصيد' : 'تمت الموافقة وإضافة الرصيد'); await list.reload(); };
  const what = (g: any) => (g.direction === 'deduct' ? `خصم ${fmtAsset(g.amount, g.asset)} من ${g.driver_name}` : `إضافة ${fmtAsset(g.amount, g.asset)} إلى ${g.driver_name}`);
  const reject = async (g: any) => {
    const reason = await askText(`رفض ${what(g)}`, { label: 'سبب الرفض', minLength: 2 });
    if (!reason) return;
    await api.post(`/v1/admin/grant-requests/${g.id}/reject`, { reason }); toast('تم رفض الطلب'); await list.reload();
  };
  return (
    <div>
      <PageHead title="طلبات إضافة الرصيد وخصمه" sub="رصيد أو نقاط طلب موظف الإكرامية إضافتها أو خصمها يدوياً. ما فوق الحد لا يتغير قبل موافقتك" />
      <div className="toolbar">
        <Field label="الحالة"><select value={status} onChange={(e) => setStatus(e.target.value)}>
          {['pending', 'approved', 'rejected', 'all'].map((s) => <option key={s} value={s}>{s === 'all' ? 'الكل' : statusText(s)}</option>)}
        </select></Field>
      </div>
      <ErrorBox error={list.error} />
      {list.loading && !list.data ? <Spinner /> : !list.data?.length ? <Empty /> : (
        <div className="table-wrap"><table>
          <thead><tr><th>موظف الإكرامية</th><th>إلى</th><th className="num">المقدار</th><th>السبب</th><th>الحالة</th><th>التاريخ</th><th /></tr></thead>
          <tbody>{list.data.map((g: any) => (
            <tr key={g.id}>
              <td><b>{g.requested_by_name}</b>{g.device_name && <div className="muted small">{g.device_name}</div>}<BranchOf name={g.branch_name} /></td>
              <td><Link to={`/drivers/${g.driver_id}`}>{g.driver_name}</Link></td><td className="num"><b style={g.direction === 'deduct' ? { color: 'var(--danger)' } : undefined}>{g.direction === 'deduct' ? '−' : ''}{fmtAsset(g.amount, g.asset)}</b></td><td>{g.direction === 'deduct' && <span className="chip red" style={{ marginInlineEnd: 6 }}>خصم</span>}{g.source === 'reward_extra' && <span className="chip" style={{ marginInlineEnd: 6 }}>زيادة فوق الحد عند الوصول</span>}{g.reason}</td>
              <td><Badge status={g.status} />{g.auto_approved ? <div className="muted small">مباشرة ضمن الحد</div> : g.decided_by_name && <div className="muted small">{g.decided_by_name}{g.reject_reason ? `: ${g.reject_reason}` : ''}</div>}</td><td>{fmtDateTime(g.created_at)}</td>
              <td>{g.status === 'pending' && <div className="row" style={{ flexWrap: 'nowrap' }}>
                <ActionButton className="btn small" confirm={`${what(g)}؟`} confirmBody={`طلبها ${g.requested_by_name}. السبب: ${g.reason}`} onClick={() => approve(g)}>موافقة</ActionButton>
                <ActionButton className="btn small danger" onClick={() => reject(g)}>رفض</ActionButton>
              </div>}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </div>
  );
}

/** Kitchen asked for food above the limits. Approval hands it out at once, in the cashier's name, and tells the cashier. */
export function FoodRequests() {
  const [status, setStatus] = useState('pending');
  const list = useLoad(() => api.get(`/v1/admin/food-requests${status !== 'all' ? `?status=${status}` : ''}`), [status]);
  useLive(api.live, ['food_requests'], list.reload);
  const approve = async (g: any) => { await api.post(`/v1/admin/food-requests/${g.id}/approve`, {}); toast('تمت الموافقة وصُرف الطلب'); await list.reload(); };
  const reject = async (g: any) => {
    const reason = await askText(`رفض طلب ${g.cashier_name} لـ ${g.driver_name}`, { label: 'سبب الرفض', minLength: 2 });
    if (!reason) return;
    await api.post(`/v1/admin/food-requests/${g.id}/reject`, { reason }); toast('تم رفض الطلب'); await list.reload();
  };
  return (
    <div>
      <PageHead title="طلبات الطعام الإضافية" sub="ما طلب كاشير المطبخ صرفه فوق وجبة الزيارة والحد المسموح له. الموافقة تصرفه فوراً ويصل للكاشير تنبيه" />
      <div className="toolbar">
        <Field label="الحالة"><select value={status} onChange={(e) => setStatus(e.target.value)}>
          {['pending', 'approved', 'rejected', 'expired', 'all'].map((s) => <option key={s} value={s}>{s === 'all' ? 'الكل' : statusText(s)}</option>)}
        </select></Field>
      </div>
      <ErrorBox error={list.error} />
      {list.loading && !list.data ? <Spinner /> : !list.data?.length ? <Empty /> : (
        <div className="table-wrap"><table>
          <thead><tr><th>الكاشير</th><th>إلى</th><th>المطلوب</th><th>الباقي من وجبته</th><th>السبب</th><th>الحالة</th><th>التاريخ</th><th /></tr></thead>
          <tbody>{list.data.map((g: any) => (
            <tr key={g.id}>
              <td><b>{g.cashier_name}</b><BranchOf name={g.branch_name} /></td>
              <td><Link to={`/drivers/${g.driver_id}`}>{g.driver_name}</Link></td>
              <td><b>{g.lines_text}</b></td>
              <td className="small">{g.balance_text || 'لا شيء'}</td>
              <td>{g.reason}</td>
              <td><Badge status={g.status} />{g.decided_by_name && <div className="muted small">{g.decided_by_name}{g.reject_reason ? `: ${g.reject_reason}` : ''}</div>}</td>
              <td>{fmtDateTime(g.created_at)}</td>
              <td>{g.status === 'pending' && <div className="row" style={{ flexWrap: 'nowrap' }}>
                <ActionButton className="btn small" confirm={`صرف ${g.lines_text} لـ ${g.driver_name}؟`} confirmBody={`طلبها ${g.cashier_name}. السبب: ${g.reason}`} onClick={() => approve(g)}>موافقة</ActionButton>
                <ActionButton className="btn small danger" onClick={() => reject(g)}>رفض</ActionButton>
              </div>}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </div>
  );
}

const IDENTIFY_STATUS: Record<string, string> = { pending: 'بانتظار الموافقة', active: 'مفتوح الآن', ended: 'انتهى', rejected: 'مرفوض', expired: 'انتهى بدون رد' };
/** Drivers served without phone or card: requests (forgotten PIN) to approve, and every PIN identification for review. */
export function IdentifyRequests() {
  const [status, setStatus] = useState('pending');
  const [method, setMethod] = useState('');
  const qs = new URLSearchParams({ ...(status !== 'all' ? { status } : {}), ...(method ? { method } : {}) }).toString();
  const list = useLoad(() => api.get(`/v1/admin/identify-requests${qs ? `?${qs}` : ''}`), [qs]);
  useLive(api.live, ['identify_requests'], list.reload);
  const approve = async (g: any) => { await api.post(`/v1/admin/identify-requests/${g.id}/approve`, {}); toast('تمت الموافقة. يكمل الكاشير الآن'); await list.reload(); };
  const reject = async (g: any) => {
    const reason = await askText(`رفض خدمة ${g.driver_name} بدون رمز`, { label: 'سبب الرفض', minLength: 2 });
    if (!reason) return;
    await api.post(`/v1/admin/identify-requests/${g.id}/reject`, { reason }); toast('تم رفض الطلب'); await list.reload();
  };
  return (
    <div>
      <PageHead title="خدمة بدون هاتف" sub="سائق أو مرافق جاء بدون هاتف وبدون كارت. الكاشير يبحث برقم هاتفه ويقارن الصورة ويخدمه مباشرة، حتى العدد اليومي في «الحدود»؛ بعده ينتظر موافقتك هنا" />
      <div className="toolbar">
        <Field label="الحالة"><select value={status} onChange={(e) => setStatus(e.target.value)}>
          {['pending', 'active', 'ended', 'rejected', 'expired', 'all'].map((s) => <option key={s} value={s}>{s === 'all' ? 'الكل' : IDENTIFY_STATUS[s]}</option>)}
        </select></Field>
        <Field label="الطريقة"><select value={method} onChange={(e) => setMethod(e.target.value)}>
          <option value="">الكل</option><option value="direct">مباشرة من الكاشير</option><option value="pin">بالرقم السري</option><option value="approval">بموافقة الإدارة</option>
        </select></Field>
      </div>
      <ErrorBox error={list.error} />
      {list.loading && !list.data ? <Spinner /> : !list.data?.length ? <Empty /> : (
        <div className="table-wrap"><table>
          <thead><tr><th>الكاشير</th><th>السائق</th><th>الطريقة</th><th>السبب</th><th>الحالة</th><th>التاريخ</th><th /></tr></thead>
          <tbody>{list.data.map((g: any) => (
            <tr key={g.id}>
              <td><b>{g.cashier_name}</b><BranchOf name={g.branch_name} /></td>
              <td><Link to={`/drivers/${g.driver_id}`}>{g.driver_name}</Link><div className="muted small ltr">{g.driver_phone}</div></td>
              <td>{g.method === 'direct' ? 'مباشرة من الكاشير' : g.method === 'pin' ? 'بالرقم السري' : 'بموافقة الإدارة'}</td>
              <td>{g.reason ?? '—'}</td>
              <td><span className="chip">{IDENTIFY_STATUS[g.status] ?? g.status}</span>{g.decided_by_name && <div className="muted small">{g.decided_by_name}{g.reject_reason ? `: ${g.reject_reason}` : ''}</div>}</td>
              <td>{fmtDateTime(g.created_at)}</td>
              <td>{g.status === 'pending' && <div className="row" style={{ flexWrap: 'nowrap' }}>
                <ActionButton className="btn small" confirm={`خدمة ${g.driver_name} بدون رمز؟`} confirmBody={`طلبها ${g.cashier_name}. السبب: ${g.reason}. يُفتح للكاشير 15 دقيقة.`} onClick={() => approve(g)}>موافقة</ActionButton>
                <ActionButton className="btn small danger" onClick={() => reject(g)}>رفض</ActionButton>
              </div>}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </div>
  );
}

/** Doc 06 §7: offline events that failed server re-validation. */
export function Flagged() {
  const [status, setStatus] = useState('open');
  const list = useLoad(() => api.get(`/v1/admin/flagged-events?status=${status}`), [status]);
  useLive(api.live, ['flagged'], list.reload);
  const [note, setNote] = useState<Record<string, string>>({});
  const resolve = (id: string, action: string) => async () => {
    await api.post(`/v1/admin/flagged-events/${id}/resolve`, { action, ...(note[id] ? { note: note[id] } : {}) });
    toast('تم حفظ القرار'); await list.reload();
  };
  return (
    <div>
      <PageHead title="أحداث للمراجعة" sub="عمليات تمت بدون إنترنت ورفضها النظام عند المزامنة. الموافقة تنفّذها الآن (تتجاوز فترة الانتظار والحدود، لكن لا تسمح برصيد سالب)." />
      <div className="toolbar">
        <Field label="الحالة"><select value={status} onChange={(e) => setStatus(e.target.value)}>
          {['open', 'approved', 'rejected', 'written_off'].map((s) => <option key={s} value={s}>{statusText(s)}</option>)}
        </select></Field>
      </div>
      <ErrorBox error={list.error} />
      {list.loading && !list.data ? <Spinner /> : !list.data?.length ? <Empty /> : list.data.map((f: any) => (
        <div className="card" key={f.id}>
          <div className="row between">
            <b>{f.type === 'REWARD' ? `مكافأة: ${[outcomeText(f.payload?.outcome ?? 'POINTS'), f.vehicle, f.nationality].filter(Boolean).join(' · ')}` : `بيع (${f.payload?.pay_asset === 'EGP' ? 'نقدي' : 'نقاط'})`}</b>
            <span className="badge s-flagged">{reasonText(f.reason_code)}</span>
          </div>
          <p className="muted small">
            السائق: {f.driver_name ?? 'غير معروف'} · الموظف: {f.scanner_name}{f.branch_name ? ` (${f.branch_name})` : ''} · الجهاز: {f.device_name} · وقت العملية: {fmtDateTime(f.occurred_at)}
            {f.reason_detail ? <><br />التفاصيل: <span className="ltr">{f.reason_detail}</span></> : null}
          </p>
          {f.status === 'open' ? (
            <div className="row">
              <input className="grow" placeholder="ملاحظة (اختياري)" value={note[f.id] ?? ''} onChange={(e) => setNote({ ...note, [f.id]: e.target.value })} />
              <ActionButton className="btn small" disabled={!f.driver_id} onClick={resolve(f.id, 'approve')}>موافقة وتنفيذ</ActionButton>
              <ActionButton className="btn small danger" onClick={resolve(f.id, 'reject')}>رفض</ActionButton>
              {f.type === 'PURCHASE' && <ActionButton className="btn small warn" onClick={resolve(f.id, 'write_off')}>شطب كخسارة</ActionButton>}
            </div>
          ) : <p className="small"><Badge status={f.status} /> {f.resolution_note}</p>}
        </div>
      ))}
    </div>
  );
}

export const RULES: Record<string, string> = {
  GRANT_BURST: 'عدد مكافآت غير معتاد خلال ساعة', CASH_RATIO_HIGH: 'نسبة منح نقدي أعلى من المتوسط',
  COOLDOWN_EDGE: 'مكافآت متكررة عند نهاية فترة الانتظار', FAST_WITHDRAWAL: 'سحب سريع بعد أول مكافأة',
  FLAG_RATE_HIGH: 'نسبة أحداث مرفوضة عالية لجهاز', DEVICE_OFFLINE_LONG: 'جهاز بدون إنترنت لفترة طويلة',
  MANUAL_ADJUSTMENT: 'تعديل يدوي للرصيد', ADMIN_CASH_GRANT: 'منح رصيد مالي من الإدارة', RECONCILIATION_FAILED: 'خلل في مطابقة السجل المحاسبي',
};

export function Alerts() {
  const [status, setStatus] = useState('open');
  const list = useLoad(() => api.get(`/v1/admin/alerts?status=${status}`), [status]);
  useLive(api.live, ['alerts'], list.reload);
  return (
    <div>
      <PageHead title="تنبيهات الاحتيال" sub="أنماط غير معتادة يرصدها النظام تلقائياً كل بضع دقائق" />
      <div className="toolbar">
        <Field label="الحالة"><select value={status} onChange={(e) => setStatus(e.target.value)}>
          {['open', 'acknowledged', 'dismissed'].map((s) => <option key={s} value={s}>{statusText(s)}</option>)}
        </select></Field>
      </div>
      <ErrorBox error={list.error} />
      {list.loading && !list.data ? <Spinner /> : !list.data?.length ? <Empty icon={<ShieldCheck {...ic} />}>لا توجد تنبيهات</Empty> : (
        <div className="table-wrap"><table>
          <thead><tr><th>القاعدة</th><th>التفاصيل</th><th>التاريخ</th><th /></tr></thead>
          <tbody>{list.data.map((a: any) => (
            <tr key={a.id}>
              <td><b>{RULES[a.rule] ?? a.rule}</b><div className="muted small">{a.subject_type === 'driver' && a.subject_id ? <Link to={`/drivers/${a.subject_id}`}>عرض السائق</Link> : a.subject_type}</div></td>
              <td className="small"><AlertDetails d={a.details} /></td><td>{fmtDateTime(a.created_at)}</td>
              <td>{a.status === 'open' && <div className="row">
                <ActionButton className="btn small" onClick={async () => { await api.post(`/v1/admin/alerts/${a.id}/ack`); await list.reload(); }}>تمت المراجعة</ActionButton>
                <ActionButton className="btn small ghost" onClick={async () => { await api.post(`/v1/admin/alerts/${a.id}/dismiss`); await list.reload(); }}>تجاهل</ActionButton>
              </div>}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </div>
  );
}

const DETAIL_AR: Record<string, string> = {
  last_hour: 'آخر ساعة', trailing_avg: 'المعتاد في الساعة', cash_grants: 'منها نقدي', rest_avg: 'متوسط الاستراحة', occurrences: 'عدد المرات',
  lifetime_cash_minor: 'كل ما كسبه نقداً', accepted: 'المقبولة', count: 'العدد', grants: 'عدد المكافآت', window_minutes: 'خلال (دقيقة)', ratio: 'النسبة', baseline: 'المتوسط', scanner_name: 'الموظف',
  device_name: 'الجهاز', hours: 'الساعات', minutes: 'الدقائق', amount_minor: 'المبلغ', asset: 'النوع', amount: 'القيمة', reason: 'السبب', by_name: 'المانح',
  flagged: 'المرفوضة', total: 'الإجمالي', last_sync_at: 'آخر مزامنة', driver_name: 'السائق', violations: 'المخالفات', minutes_after_first: 'دقائق بعد أول مكافأة',
};
function fmtDetail(k: string, v: unknown): string {
  if (v == null) return '—';
  if (k.endsWith('_minor') && typeof v === 'number') return fmtMoney(v);
  if ((k === 'ratio' || k === 'baseline' || k === 'rest_avg') && typeof v === 'number') return `${Math.round(v * 100)}%`;
  if (k.endsWith('_at') && typeof v === 'string') return fmtDateTime(v);
  if (typeof v === 'number' && !Number.isInteger(v)) return v.toFixed(1);
  if (k === 'asset') return v === 'EGP' ? 'نقدي' : 'نقاط';
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
}
function AlertDetails({ d }: { d: Record<string, any> }) {
  return <>{Object.entries(d ?? {}).filter(([k]) => !k.endsWith('_id') && k !== 'by').map(([k, v]) => <div key={k}><span className="muted">{DETAIL_AR[k] ?? k}:</span> <b>{k === 'amount' && d.asset === 'EGP' ? fmtMoney(v) : fmtDetail(k, v)}</b></div>)}</>;
}

/** The branch a request came from, shown once there is more than one branch. */
let manyBranches: Promise<boolean> | null = null;
function BranchOf({ name }: { name?: string | null }) {
  // One request for the whole page (and a minute after), not one per row.
  const many = useLoad(() => (manyBranches ??= api.get<unknown[]>('/v1/admin/branches').then((b) => {
    setTimeout(() => { manyBranches = null; }, 60_000);
    return b.length > 1;
  })));
  return many.data && name ? <div className="muted small">{name}</div> : null;
}
