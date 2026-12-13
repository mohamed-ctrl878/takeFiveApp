import { useEffect, useState } from 'react';
import { Car, CircleSlash, CloudOff, IdCard, ShoppingCart, User, Users, X } from 'lucide-react';
import { ErrorBox, errorText, fmtMoney, fmtPoints, fmtTime, ic, isCompanion, MEMBER_TYPE_AR, Notice } from '@tf/web-common';
import { reward, scan, type DriverCard } from '../lib/actions';
import { getSnapshot } from '../lib/db';
import { api } from '../lib/session';
import { Camera } from './Camera';
import { Sell } from './Sell';

type Result = { kind: 'ok' | 'queued'; text: string } | null;

export function ScanScreen({ locked }: { locked: boolean }) {
  const [card, setCard] = useState<DriverCard | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [result, setResult] = useState<Result>(null);
  const [selling, setSelling] = useState(false);
  const [manual, setManual] = useState('');
  const [needPhoto, setNeedPhoto] = useState(false);
  const [photo, setPhoto] = useState<File | null>(null);

  useEffect(() => { void getSnapshot().then((s) => setNeedPhoto(!!s?.settings.requirePlatePhotoForCash)); }, []);

  const onCode = async (qr: string) => {
    if (busy || card) return;
    setBusy(true); setError(undefined); setResult(null);
    try { setCard(await scan(qr)); } catch (e) { setError(e); } finally { setBusy(false); }
  };

  const doReward = async (outcome: 'NONE' | 'POINTS' | 'POINTS_AND_CASH') => {
    if (!card) return;
    setBusy(true); setError(undefined);
    try {
      let evidenceKey: string | undefined;
      if (outcome === 'POINTS_AND_CASH' && needPhoto) {
        if (!photo) throw new Error('صورة اللوحة مطلوبة لمنح النقدي');
        if (navigator.onLine) {
          const u = await api.post('/v1/scanner/uploads/evidence');
          await api.upload(u.upload_url, photo);
          evidenceKey = u.key;
        }
      }
      const r = await reward(card, outcome, evidenceKey);
      const what = outcome === 'NONE' ? 'تم تسجيل الزيارة بدون مكافأة'
        : `تم منح ${fmtPoints(r.granted.points)}${r.granted.cash_minor ? ` + ${fmtMoney(r.granted.cash_minor)}` : ''}`;
      setResult({ kind: r.queued ? 'queued' : 'ok', text: r.queued ? `${what} (محفوظة، ستُرفع عند عودة الإنترنت)` : what });
      setCard(null); setPhoto(null);
    } catch (e) { setError(e); } finally { setBusy(false); }
  };

  const companion = isCompanion(card?.member_type);
  const noPoints = companion && !card?.vehicle_class.reward_points;

  if (selling && card) return <Sell card={card} onDone={(text, queued) => { setSelling(false); setCard(null); if (text) setResult({ kind: queued ? 'queued' : 'ok', text }); }} />;

  return (
    <div className="stack">
      {result && <Notice kind={result.kind === 'ok' ? 'ok' : 'warn'}>{result.text}</Notice>}
      <ErrorBox error={error} />
      {!card ? (
        locked ? <Notice kind="error">الجهاز مقفل حتى تتم المزامنة.</Notice> : (
          <>
            <Camera onCode={onCode} paused={busy} />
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
                  <div className="k">{companion ? MEMBER_TYPE_AR[card.member_type] : <><span className="ltr">{card.plate}</span> · {card.vehicle_class.name_ar}</>}</div></div>
              </div>
              {card.offline && <span className="chip red"><CloudOff {...ic} />بدون إنترنت</span>}
            </div>
            <div className="hero-grid">
              <div><div className="k">النقاط{card.offline ? ' (آخر معروف)' : ''}</div><div className="v" style={{ fontSize: '1.4rem' }}>{fmtPoints(card.balance.points)}</div></div>
              {!companion && <div><div className="k">النقدي{card.offline ? ' (آخر معروف)' : ''}</div><div className="v" style={{ fontSize: '1.4rem' }}>{fmtMoney(card.balance.cash_minor)}</div></div>}
            </div>
          </div>
          {card.cooldown.active ? (
            <Notice kind="warn">حصل على مكافأة مؤخراً. متاح مرة أخرى الساعة <b>{fmtTime(card.cooldown.next_eligible_at!)}</b></Notice>
          ) : (
            <>
              <div className="muted small" style={{ fontWeight: 700 }}>المكافأة</div>
              {noPoints ? <Notice kind="warn">لم تحدد الإدارة نقاط «{MEMBER_TYPE_AR[card.member_type]}» بعد.</Notice> : <button className="btn huge" disabled={busy} onClick={() => doReward('POINTS')}>
                <User {...ic} />{companion ? 'منح نقاط الطعام' : 'السائق وحده'} ({fmtPoints(card.vehicle_class.reward_points)})
              </button>}
              {needPhoto && !companion && (
                <label className="field"><span className="field-label">صورة لوحة المركبة (مطلوبة للنقدي)</span>
                  <input type="file" accept="image/*" capture="environment" onChange={(e) => setPhoto(e.target.files?.[0] ?? null)} /></label>
              )}
              {!companion && card.vehicle_class.reward_cash_minor > 0 && (
                <button className="btn huge brand" disabled={busy} onClick={() => doReward('POINTS_AND_CASH')}>
                  <Users {...ic} />معه ركاب ({fmtPoints(card.vehicle_class.reward_points)} + {fmtMoney(card.vehicle_class.reward_cash_minor)})
                </button>
              )}
              <button className="btn ghost block" disabled={busy} onClick={() => doReward('NONE')}><CircleSlash {...ic} />تسجيل زيارة بدون مكافأة</button>
            </>
          )}
          <button className="btn secondary block" disabled={busy} onClick={() => setSelling(true)}><ShoppingCart {...ic} />بيع من الاستراحة</button>
          <button className="btn ghost block" disabled={busy} onClick={() => { setCard(null); setError(undefined); }}><X {...ic} />إنهاء</button>
        </div>
      )}
      {busy && !card && <p className="muted center">جارٍ التحقق…</p>}
      {error && card === null ? <p className="muted small center">{errorText(error).includes('QR') ? 'اطلب منه عرض الرمز مرة أخرى.' : ''}</p> : null}
    </div>
  );
}
