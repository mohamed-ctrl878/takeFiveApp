import { useEffect, useState } from 'react';
import { Bell, BellOff, BellRing } from 'lucide-react';
import { ActionButton, Empty, fmtDateTime, ic, Notice, Spinner, toast, useLive, useLoad } from '@tf/web-common';
import { api, disablePush, enablePush, pushState } from '../lib';

export function Notifications({ onRead }: { onRead?: () => void }) {
  const list = useLoad(() => api.get<{ id: string; title: string; body: string; created_at: string; read_at: string | null }[]>('/v1/driver/notifications'));
  // Shown while open: a new one appears at once and counts as read.
  const markRead = () => api.post('/v1/driver/notifications/read').then(() => onRead?.()).catch(() => undefined);
  useEffect(() => { void markRead(); }, []);
  useLive(api.live, ['notifications'], async () => { await list.reload(); await markRead(); });
  return (
    <div className="stack">
      <PushCard />
      <div className="card">
        <div className="card-head"><h2><Bell {...ic} />الإشعارات</h2></div>
        {list.loading && !list.data ? <Spinner /> : !list.data?.length ? <Empty icon={<BellOff {...ic} />}>لا توجد إشعارات بعد</Empty> : (
          <ul className="list">
            {list.data.map((n) => (
              <li key={n.id}>
                <span className="li-ic" style={n.read_at ? undefined : { background: 'var(--red-soft)', color: 'var(--red)' }}><Bell {...ic} /></span>
                <div className="grow">
                  <div className="li-title" style={{ fontWeight: n.read_at ? 600 : 800 }}>{n.title}</div>
                  {n.body && <div className="small">{n.body}</div>}
                  <div className="li-sub">{fmtDateTime(n.created_at)}</div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

/** Phone notifications (Web Push): reach the driver even when the app is closed. */
function PushCard() {
  const [state, setState] = useState<string>('…');
  const refresh = () => pushState().then(setState);
  useEffect(() => { void refresh(); }, []);
  if (state === '…' || state === 'unavailable') return null;
  if (state === 'unsupported') return <Notice>متصفح هاتفك لا يدعم الإشعارات. على آيفون: ثبّت التطبيق على الشاشة الرئيسية أولاً (iOS 16.4 أو أحدث).</Notice>;
  if (state === 'denied') return <Notice kind="warn">الإشعارات محظورة لهذا التطبيق. فعّلها من إعدادات المتصفح أو الهاتف.</Notice>;
  return (
    <div className="card row">
      <span className="li-ic" style={{ width: 42, height: 42, borderRadius: 12, display: 'grid', placeItems: 'center', background: state === 'on' ? 'var(--ok-soft)' : 'var(--navy-soft)', color: state === 'on' ? 'var(--ok)' : 'var(--navy)' }}><BellRing {...ic} /></span>
      <div className="grow">
        <b>{state === 'on' ? 'إشعارات الهاتف مفعّلة' : 'فعّل إشعارات الهاتف'}</b>
        <div className="muted small">{state === 'on' ? 'ستصلك المكافآت وطلبات الدفع وتحويلات السحب حتى والتطبيق مغلق.' : 'لتعرف فوراً بالمكافآت وطلبات الدفع وتحويلات السحب.'}</div>
      </div>
      {state === 'on'
        ? <ActionButton className="btn small ghost" onClick={async () => { await disablePush(); await refresh(); toast('تم إيقاف إشعارات الهاتف', 'info'); }}>إيقاف</ActionButton>
        : <ActionButton className="btn small brand" onClick={async () => { await enablePush(); await refresh(); toast('تم تفعيل إشعارات الهاتف'); }}>تفعيل</ActionButton>}
    </div>
  );
}
