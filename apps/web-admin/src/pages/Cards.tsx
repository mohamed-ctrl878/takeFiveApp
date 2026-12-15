import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Ban, CreditCard, Download, Printer } from 'lucide-react';
import {
  ActionButton, askConfirm, askText, Empty, ErrorBox, errorText, Field, fmtDateTime, ic, MEMBER_TYPE_AR, type MemberType, Notice, PageHead, Spinner, toast, useLive, useLoad,
} from '@tf/web-common';
import { api, latinNumber } from '../lib';
import { downloadCard, printCards, serialText } from '../card-image';

const STATUS: Record<string, [string, string]> = { blank: ['غير مربوط', 'pending'], linked: ['مربوط', 'active'], cancelled: ['ملغى', 'revoked'] };
const CardBadge = ({ status }: { status: string }) => <span className={`badge s-${STATUS[status]![1]}`}>{STATUS[status]![0]}</span>;

async function cancel(k: { id: string; serial: number }, after: () => Promise<unknown>) {
  const reason = await askText(`إلغاء الكارت رقم ${serialText(k.serial)}؟`, {
    label: 'السبب (مثال: تالف، مسروق)', minLength: 2, confirmText: 'إلغاء الكارت نهائياً', body: 'يتوقف فوراً ولا يمكن تشغيله مرة أخرى. الرصيد يبقى في الحساب، ويمكن ربط كارت جديد.',
  });
  if (!reason) return;
  try { await api.post(`/v1/admin/cards/${k.id}/cancel`, { reason }); toast('تم إلغاء الكارت'); await after(); } catch (e) { toast(errorText(e), 'error'); }
}

const PrintButtons = ({ id }: { id: string }) => (
  <>
    <ActionButton className="btn small secondary" onClick={() => printCards([id])}><Printer {...ic} />طباعة</ActionButton>
    <ActionButton className="btn small ghost" onClick={() => downloadCard(id)}><Download {...ic} />صورة</ActionButton>
  </>
);

export function Cards() {
  const [status, setStatus] = useState('');
  const [q, setQ] = useState('');
  const [count, setCount] = useState('10');
  const list = useLoad(() => api.get(`/v1/admin/cards?${new URLSearchParams({ ...(status ? { status } : {}), ...(q.trim() ? { q: latinNumber(q.trim()) } : {}) })}`), [status, q]);
  useLive(api.live, ['cards'], list.reload);
  const n = Number(latinNumber(count));
  const valid = Number.isInteger(n) && n >= 1 && n <= 100;
  const blanks: string[] = (list.data ?? []).filter((k: any) => k.status === 'blank').map((k: any) => k.id).reverse();
  return (
    <div className="stack">
      <PageHead title="الكروت المطبوعة" sub="كارت دائم عليه رمز QR، يُربط بحساب واحد فقط: سائق أو مصور أو أمن أو قائد رحلة" />
      <div className="card">
        <div className="card-head"><h2><CreditCard {...ic} />كروت جديدة</h2></div>
        <p className="muted small">تُطبع فارغة بدون اسم، ثم يربطها صاحبها بمسحها من تطبيقه، أو تربطها أنت برقمها من صفحة حسابه. لا تعمل قبل الربط.</p>
        <div className="toolbar">
          <Field label="العدد (حتى 100)"><input inputMode="numeric" value={count} onChange={(e) => setCount(e.target.value)} /></Field>
          <ActionButton className="btn brand" disabled={!valid} onClick={async () => {
            const made: { id: string }[] = await api.post('/v1/admin/cards', { count: n });
            await list.reload(); await printCards(made.map((k) => k.id));
          }}><Printer {...ic} />إنشاء وطباعة</ActionButton>
          {blanks.length > 0 && <ActionButton className="btn secondary" onClick={() => printCards(blanks.slice(0, 100))}>طباعة غير المربوطة ({Math.min(blanks.length, 100)})</ActionButton>}
        </div>
        <Notice kind="warn">من يحمل الكارت أو صورة رمزه يستطيع شراء الطعام وسحب المال من الحساب المربوط به، بدون رقم سري. احفظ الكروت الفارغة في مكان مغلق، وألغِ الكارت فوراً عند ضياعه.</Notice>
      </div>
      <div className="toolbar">
        <Field label="الحالة"><select value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">الكل</option>{Object.entries(STATUS).map(([k, v]) => <option key={k} value={k}>{v[0]}</option>)}
        </select></Field>
        <Field label="بحث (رقم الكارت أو الاسم)"><input value={q} onChange={(e) => setQ(e.target.value)} /></Field>
      </div>
      <ErrorBox error={list.error} />
      {list.loading && !list.data ? <Spinner /> : !list.data?.length ? <Empty>لا توجد كروت</Empty> : (
        <div className="table-wrap"><table>
          <thead><tr><th>رقم الكارت</th><th>الحالة</th><th>صاحبه</th><th>التفاصيل</th><th>إجراء</th></tr></thead>
          <tbody>{list.data.map((k: any) => (
            <tr key={k.id}>
              <td><b className="ltr">{serialText(k.serial)}</b></td><td><CardBadge status={k.status} /></td>
              <td>{k.user_id ? <><Link to={`/drivers/${k.user_id}`}>{k.name}</Link> <span className="muted small">{MEMBER_TYPE_AR[k.member_type as MemberType]}</span></> : '—'}</td>
              <td className="small">{k.status === 'cancelled' ? `ألغاه ${k.cancelled_by_name ?? '—'} · ${fmtDateTime(k.cancelled_at)}${k.cancel_reason ? ` · ${k.cancel_reason}` : ''}`
                : k.status === 'linked' ? `ربطه ${k.linked_by_name ?? '—'} · ${fmtDateTime(k.linked_at)}` : `أُنشئ ${fmtDateTime(k.created_at)}`}</td>
              <td>{k.status !== 'cancelled' && <div className="row" style={{ gap: '.35rem', flexWrap: 'nowrap' }}>
                <PrintButtons id={k.id} /><button className="btn small danger" onClick={() => void cancel(k, list.reload)}><Ban {...ic} />إلغاء</button>
              </div>}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </div>
  );
}

/** On the account page: the card of this person, or the two ways to give them one. */
export function MemberCard({ userId, name }: { userId: string; name: string }) {
  const cards = useLoad(() => api.get(`/v1/admin/cards?status=linked&user_id=${userId}`), [userId]);
  useLive(api.live, ['cards'], cards.reload);
  const [serial, setSerial] = useState('');
  const n = Number(latinNumber(serial.trim()));
  const k = cards.data?.[0];
  return (
    <div className="card">
      <div className="card-head"><h2><CreditCard {...ic} />الكارت المطبوع</h2></div>
      <ErrorBox error={cards.error} />
      {cards.loading && !cards.data ? <Spinner /> : k ? (
        <div className="row between">
          <div>كارت رقم <b className="ltr">{serialText(k.serial)}</b> <CardBadge status="linked" /><div className="muted small">ربطه {k.linked_by_name ?? '—'} · {fmtDateTime(k.linked_at)}</div></div>
          <div className="row"><PrintButtons id={k.id} /><button className="btn small danger" onClick={() => void cancel(k, cards.reload)}><Ban {...ic} />إلغاء الكارت</button></div>
        </div>
      ) : (
        <>
          <p className="muted small">لا يوجد كارت مربوط. اكتب الرقم المطبوع على كارت فارغ، أو أصدر كارتاً جديداً باسمه.</p>
          <div className="toolbar">
            <Field label="رقم الكارت"><input className="ltr" inputMode="numeric" placeholder="00012" value={serial} onChange={(e) => setSerial(e.target.value)} /></Field>
            <ActionButton className="btn" disabled={!(Number.isInteger(n) && n > 0)} confirm={`ربط الكارت رقم ${serialText(n || 0)} بحساب ${name}؟`} done="تم ربط الكارت"
              onClick={async () => { await api.post(`/v1/admin/drivers/${userId}/card`, { serial: n }); setSerial(''); await cards.reload(); }}>ربط</ActionButton>
            <ActionButton className="btn brand" onClick={async () => {
              if (!(await askConfirm(`إصدار كارت جديد باسم ${name}؟`, { body: 'يُربط بحسابه فوراً، ثم تفتح نافذة الطباعة.', confirmText: 'إصدار وطباعة' }))) return;
              const made = await api.post(`/v1/admin/drivers/${userId}/card`, {});
              await cards.reload(); await printCards([made.id]);
            }}><Printer {...ic} />إصدار وطباعة كارت باسمه</ActionButton>
          </div>
        </>
      )}
    </div>
  );
}
