import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, Banknote, Car, CircleSlash, CloudOff, HandCoins, IdCard, MinusCircle, Phone, ShoppingCart, User, X } from 'lucide-react';
import { ApiError, Camera, compressImage, ErrorBox, errorText, fmtAsset, fmtMoney, fmtPoints, fmtTime, ic, isCompanion, isWorker, MEMBER_TYPE_AR, Notice } from '@tf/web-common';
import { reward, scan, type DriverCard, type Trip } from '../lib/actions';
import { getSnapshot } from '../lib/db';
import { api } from '../lib/session';
import { CashOut } from './CashOut';
import { NoPhone } from './NoPhone';
import { ManualDeduct, ManualGrant } from './ManualGrant';
import { Sell } from './Sell';
import { TripReward } from './TripReward';
import { ManualReward } from './ManualReward';

type Result = { kind: 'ok' | 'queued'; text: string } | null;

/** `cashOut`: the same scan, but it opens the withdrawal form straight away. */
export function ScanScreen({ locked, cashOut }: { locked: boolean; cashOut?: boolean }) {
  const [card, setCard] = useState<DriverCard | null>(null);
  const [busy, setBusy] = useState(false);
  const scanning = useRef(false); // the camera can report twice before React re-renders, and a QR scans only once
  const [error, setError] = useState<unknown>();
  const [result, setResult] = useState<Result>(null);
  const [selling, setSelling] = useState(false);
  const [granting, setGranting] = useState(false);
  const [deducting, setDeducting] = useState(false);
  const [cashing, setCashing] = useState(false);
  const [manual, setManual] = useState('');
  const [noPhone, setNoPhone] = useState(false);
  const [needPhoto, setNeedPhoto] = useState(false);
  const [photo, setPhoto] = useState<File | null>(null);

  useEffect(() => { void getSnapshot().then((s) => setNeedPhoto(!!s?.settings.requirePlatePhotoForCash)); }, []);

  const onCode = async (qr: string) => {
    if (scanning.current || busy || card) return;
    scanning.current = true; setBusy(true); setError(undefined); setResult(null);
    try { setCard(await scan(qr)); } catch (e) { setError(e); } finally { scanning.current = false; setBusy(false); }
  };

  const doReward = async (outcome: 'NONE' | 'POINTS' | 'POINTS_AND_CASH', trip: Trip = {}) => {
    if (!card) return;
    setBusy(true); setError(undefined);
    try {
      let evidenceKey: string | undefined;
      if (outcome === 'POINTS_AND_CASH' && needPhoto) {
        if (!photo) throw new Error('صورة اللوحة مطلوبة لمنح النقدي');
        if (navigator.onLine) {
          // The camera photo is shrunk to a JPEG first: the server stores plate photos as JPEG and refuses big files.
          const img = await compressImage(photo);
          if (img.type !== 'image/jpeg') throw new ApiError('UNSUPPORTED_IMAGE', 0, {});
          const u = await api.post('/v1/scanner/uploads/evidence');
          await api.upload(u.upload_url, img);
          evidenceKey = u.key;
        }
      }
      const r = await reward(card, outcome, trip, evidenceKey);
      const what = outcome === 'NONE' ? 'تم تسجيل الزيارة بدون مكافأة'
        : r.cash_out ? `تمت إضافة رصيد ${fmtMoney(r.cash_out.amount_minor)} وسحبه نقداً: سلّمه للسائق${r.granted.points ? ` · ومنح ${fmtPoints(r.granted.points)}` : ''}${r.food?.length ? ` + وجبة: ${r.food.map((f) => `${f.name_ar} ${f.qty}`).join('، ')}` : ''} · رصيده الآن ${fmtMoney(r.driver_balance?.cash_minor ?? 0)} · مرجع ${r.cash_out.reference}`
        : `تم منح ${fmtPoints(r.granted.points)}${r.granted.cash_minor ? ` + ${fmtMoney(r.granted.cash_minor)}` : ''}${r.food?.length ? ` + وجبة: ${r.food.map((f) => `${f.name_ar} ${f.qty}`).join('، ')}` : ''}`;
      const waiting = (r.extra?.requested ?? []).map((q) => fmtAsset(q.amount, q.asset));
      const text = waiting.length ? `${what}. وأُرسلت زيادة ${waiting.join(' + ')} للإدارة للموافقة` : what;
      setResult({ kind: r.queued ? 'queued' : 'ok', text: r.queued ? `${text} (محفوظة، ستُرفع عند عودة الإنترنت)` : text });
      setCard(null); setPhoto(null);
    } catch (e) { setError(e); } finally { setBusy(false); }
  };

  const companion = isCompanion(card?.member_type);
  const noPoints = companion && !card?.companion_points;
  const worker = isWorker(card?.member_type);

  if (selling && card) return <Sell card={card} onDone={(text, queued) => { setSelling(false); setCard(null); if (text) setResult({ kind: queued ? 'queued' : 'ok', text }); }} />;

  if (card && (cashOut || cashing)) return <CashOut card={card} onDone={(text) => { setCashing(false); if (text || cashOut) setCard(null); if (text) setResult({ kind: 'ok', text }); }} />;

  if (noPhone && !card) return <NoPhone onCancel={() => setNoPhone(false)} onToken={(t) => { setNoPhone(false); void onCode(t); }} />;

  if (deducting && card) return <ManualDeduct card={card} onDone={(text, done) => { setDeducting(false); if (text) { setCard(null); setResult({ kind: done ? 'ok' : 'queued', text }); } }} />;

  if (granting && card) return <ManualGrant card={card} onDone={(text) => { setGranting(false); if (text) { setCard(null); setResult({ kind: 'queued', text }); } }} />;

  return (
    <div className="stack">
      {result && <Notice kind={result.kind === 'ok' ? 'ok' : 'warn'}>{result.text}</Notice>}
      <ErrorBox error={error} />
      {!card ? (
        locked ? <Notice kind="error">الجهاز مقفل حتى تتم المزامنة.</Notice> : (
          <>
            {cashOut && <div className="card tight"><h2 style={{ margin: 0 }}><Banknote {...ic} /> سحب مال لسائق</h2><p className="muted small" style={{ margin: '.3rem 0 0' }}>امسح رمز السائق ليظهر رصيده المتاح للسحب.</p></div>}
            {!cashOut && <Link className="btn block" to="/cash-out"><Banknote {...ic} />سحب مال لسائق</Link>}
            <Camera onCode={onCode} paused={busy} />
            {!cashOut && <button className="btn secondary block" disabled={busy} onClick={() => { setError(undefined); setResult(null); setNoPhone(true); }}><Phone {...ic} />سائق بدون هاتف أو كارت</button>}
            {cashOut && <Link className="btn ghost block" to="/"><ArrowRight {...ic} />رجوع للمسح العادي</Link>}
            <details>
              <summary className="muted">إدخال الرمز يدوياً</summary>
              <form className="row" onSubmit={(e) => { e.preventDefault(); void onCode(manual.trim()); setManual(''); }}>
                <input className="grow ltr" value={manual} onChange={(e) => setManual(e.target.value)} placeholder="الصق نص الرمز" />
                <button className="btn">تحقق</button>
              </form>
            </details>
          </>
        )
      ) : (
        <div className="stack">
          <div className="hero">
            <div className="row between" style={{ position: 'relative', zIndex: 1, marginBottom: '.8rem' }}>
              <div className="row">
                <span style={{ width: 44, height: 44, borderRadius: 14, background: 'rgba(255,255,255,.15)', display: 'grid', placeItems: 'center' }}>{companion ? <IdCard {...ic} /> : <Car {...ic} />}</span>
                <div><div style={{ fontWeight: 800, fontSize: '1.15rem' }}>{card.name}</div>
                  <div className="k">{companion ? MEMBER_TYPE_AR[card.member_type] : <span className="ltr">{card.plate}</span>}</div></div>
              </div>
              {card.offline && <span className="chip red"><CloudOff {...ic} />بدون إنترنت</span>}
            </div>
            {!worker && <div className="hero-grid">
              <div><div className="k">النقاط{card.offline ? ' (آخر معروف)' : ''}</div><div className="v" style={{ fontSize: '1.4rem' }}>{fmtPoints(card.balance.points)}</div></div>
              {!companion && <div><div className="k">النقدي{card.offline ? ' (آخر معروف)' : ''}</div><div className="v" style={{ fontSize: '1.4rem' }}>{fmtMoney(card.balance.cash_minor)}</div></div>}
            </div>}
          </div>
          {worker ? <Notice kind="info">عامل في المكان: لا تُمنح له مكافآت ولا يُباع له من البوابة. يستلم حصته اليومية من الطعام والمشروبات بمسح رمزه عند كاشير الطعام أو المشروبات.</Notice> : <>
          {card.manual && <Notice kind="info">خدمة بدون هاتف (بحث برقم الهاتف): المكافأة والإضافة فقط، بدون بيع أو سحب.</Notice>}
          {card.card_serial && <Notice kind="warn">كارت مطبوع رقم <b className="ltr">{String(card.card_serial).padStart(5, '0')}</b>. تأكد أن حامله هو <b>{card.name}</b>.</Notice>}
          {card.cooldown.active ? (
            <Notice kind="warn">حصل على مكافأة مؤخراً. متاح مرة أخرى الساعة <b>{fmtTime(card.cooldown.next_eligible_at!)}</b></Notice>
          ) : (
            <>
              {card.options && card.gate?.mode === 'manual' ? (
                <ManualReward options={card.options} max={card.gate.manual_max} busy={busy} onGive={doReward} offline={card.offline}
                  cashOut={!card.offline && !card.manual && (!card.withdrawal_methods || card.withdrawal_methods.includes('cash')) ? { name: card.name, balance_minor: card.balance.cash_minor } : undefined} photo={needPhoto && (
                  <label className="field"><span className="field-label">صورة لوحة المركبة (مطلوبة للنقدي)</span>
                    <input type="file" accept="image/*" capture="environment" onChange={(e) => setPhoto(e.target.files?.[0] ?? null)} /></label>
                )} />
              ) : card.options ? (
                <TripReward options={card.options} busy={busy} onGive={doReward} extraLeft={card.offline ? undefined : card.extra_left}
                  cashOut={!card.offline && !card.manual && (!card.withdrawal_methods || card.withdrawal_methods.includes('cash')) ? { name: card.name, balance_minor: card.balance.cash_minor } : undefined} photo={needPhoto && (
                  <label className="field"><span className="field-label">صورة لوحة المركبة (مطلوبة للنقدي)</span>
                    <input type="file" accept="image/*" capture="environment" onChange={(e) => setPhoto(e.target.files?.[0] ?? null)} /></label>
                )} />
              ) : noPoints ? <Notice kind="warn">لم تحدد الإدارة نقاط «{MEMBER_TYPE_AR[card.member_type]}» بعد.</Notice> : <button className="btn huge" disabled={busy} onClick={() => doReward('POINTS')}>
                <User {...ic} />منح نقاط الطعام ({fmtPoints(card.companion_points ?? 0)})
              </button>}
              <button className="btn ghost block" disabled={busy} onClick={() => doReward('NONE')}><CircleSlash {...ic} />تسجيل زيارة بدون مكافأة</button>
            </>
          )}
          {!card.manual && <button className="btn secondary block" disabled={busy} onClick={() => setSelling(true)}><ShoppingCart {...ic} />بيع من الاستراحة</button>}
          {!card.offline && !companion && !card.manual && <button className="btn block" disabled={busy} onClick={() => setCashing(true)}><Banknote {...ic} />سحب مال</button>}
          {!card.offline && <button className="btn ghost block" disabled={busy} onClick={() => setGranting(true)}><HandCoins {...ic} />إضافة رصيد يدوياً (بموافقة الإدارة)</button>}
          {!card.offline && card.deduct_left && (card.balance.points > 0 || (!companion && card.balance.cash_minor > 0)) &&
            <button className="btn ghost block" disabled={busy} onClick={() => setDeducting(true)}><MinusCircle {...ic} />خصم من الرصيد</button>}
          </>}
          <button className="btn ghost block" disabled={busy} onClick={() => { setCard(null); setError(undefined); }}><X {...ic} />إنهاء</button>
        </div>
      )}
      {busy && !card && <p className="muted center">جارٍ التحقق…</p>}
      {error && card === null ? <p className="muted small center">{errorText(error).includes('QR') ? 'اطلب منه عرض الرمز مرة أخرى.' : ''}</p> : null}
    </div>
  );
}
