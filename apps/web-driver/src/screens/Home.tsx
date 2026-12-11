import { useCallback, useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { ErrorBox, fmtAsset, fmtMoney, fmtPoints, useInterval, useLoad, useRealtime } from '@tf/web-common';
import { api, makeQr, nowSec, signText, type DeviceKey, type Me } from '../lib';

const ROTATE_SEC = 30;

interface Order {
  order_id: string; status: string; pay_asset: 'POINTS' | 'EGP'; total: number; expires_at: string; confirm_message: string;
  items: { name_snapshot: string; qty: number; line_total: number }[];
}

export function Home({ me, deviceKey }: { me: Me; deviceKey: DeviceKey }) {
  const wallet = useLoad(() => api.get<{ points: number; cash_minor: number }>('/v1/driver/wallet'));
  const canvas = useRef<HTMLCanvasElement>(null);
  const [left, setLeft] = useState(ROTATE_SEC);
  const [qrError, setQrError] = useState<unknown>();
  const [order, setOrder] = useState<Order | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const render = useCallback(async () => {
    try {
      const text = await makeQr(deviceKey);
      if (canvas.current) await QRCode.toCanvas(canvas.current, text, { errorCorrectionLevel: 'M', margin: 2, scale: 8 });
      setQrError(undefined);
    } catch (e) { setQrError(e); }
  }, [deviceKey]);

  // Rotate on the 30 s boundary of corrected time.
  useEffect(() => { void render(); }, [render]);
  useInterval(() => {
    const remaining = ROTATE_SEC - (Math.floor(nowSec()) % ROTATE_SEC);
    setLeft(remaining);
    if (remaining === ROTATE_SEC) void render();
  }, 1000);

  // Keep the screen on while the QR is shown (where supported).
  useEffect(() => {
    let lock: any;
    (navigator as any).wakeLock?.request('screen').then((l: any) => { lock = l; }).catch(() => undefined);
    return () => { lock?.release?.(); };
  }, []);

  const checkPending = useCallback(async () => {
    try {
      const list = await api.get<Order[]>('/v1/driver/orders/pending');
      setOrder((cur) => cur ?? list[0] ?? null);
    } catch { /* ignore */ }
  }, []);
  useEffect(() => { void checkPending(); }, [checkPending]);
  useInterval(checkPending, 5000);

  useRealtime(api.tokens?.access_token, {
    'wallet.updated': (d) => { wallet.setData(d.balance); if (d.reason === 'reward') flash('تمت إضافة مكافأة 🎉'); },
    'order.confirmation_requested': (o: Order) => setOrder(o),
    'order.cancelled': (o: Order) => setOrder((cur) => (cur?.order_id === o.order_id ? null : cur)),
  });

  const flash = (t: string) => { setToast(t); setTimeout(() => setToast(null), 4000); void wallet.reload(); };

  return (
    <div className="stack">
      {toast && <div className="alert ok center">{toast}</div>}
      <div className="qr-box">
        <canvas ref={canvas} aria-label="رمز QR الخاص بك" />
        <div className="qr-timer" aria-hidden><div style={{ width: `${(left / ROTATE_SEC) * 100}%` }} /></div>
        <p className="muted small" style={{ margin: '.4rem 0 0' }}>يتجدد الرمز تلقائياً كل {ROTATE_SEC} ثانية. اعرضه على موظف الاستراحة.</p>
        <ErrorBox error={qrError} />
      </div>
      <div className="stats">
        <div className="card stat"><span className="k">النقاط</span><span className="v">{wallet.data ? fmtPoints(wallet.data.points) : '—'}</span></div>
        <div className="card stat"><span className="k">الرصيد النقدي</span><span className="v">{wallet.data ? fmtMoney(wallet.data.cash_minor) : '—'}</span></div>
      </div>
      <p className="muted small center">{me.name} · <span className="ltr">{me.plate}</span> · {me.vehicle_class_name}</p>
      {order && <ConfirmOrder order={order} deviceKey={deviceKey} onClose={(paid) => { setOrder(null); if (paid) flash('تم الدفع بنجاح'); }} />}
    </div>
  );
}

/** Doc 04 §5 / T7: the driver sees the exact total and confirms with a signature by the phone key. */
function ConfirmOrder({ order, deviceKey, onClose }: { order: Order; deviceKey: DeviceKey; onClose: (paid: boolean) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [secs, setSecs] = useState(Math.max(0, Math.round((Date.parse(order.expires_at) - Date.now()) / 1000)));
  useInterval(() => setSecs((s) => Math.max(0, s - 1)), 1000);

  const act = async (confirm: boolean) => {
    setBusy(true); setError(undefined);
    try {
      if (confirm) {
        const signature = await signText(deviceKey, order.confirm_message);
        await api.post(`/v1/driver/orders/${order.order_id}/confirm`, { kid: deviceKey.kid, signature });
      } else {
        await api.post(`/v1/driver/orders/${order.order_id}/decline`);
      }
      onClose(confirm);
    } catch (e) { setError(e); setBusy(false); }
  };

  return (
    <div className="modal-back" role="dialog" aria-modal="true">
      <div className="modal stack">
        <h2>تأكيد الدفع</h2>
        <ul className="list">
          {order.items.map((i, n) => (
            <li key={n}><span className="grow">{i.name_snapshot} × {i.qty}</span><span>{fmtAsset(i.line_total, order.pay_asset)}</span></li>
          ))}
        </ul>
        <div className="card center"><div className="muted">الإجمالي</div><div style={{ fontSize: '1.8rem', fontWeight: 800 }}>{fmtAsset(order.total, order.pay_asset)}</div></div>
        <p className="muted small center">تأكد أن المبلغ صحيح قبل التأكيد. ينتهي الطلب خلال {secs} ثانية.</p>
        <ErrorBox error={error} />
        <button className="btn huge" disabled={busy || secs === 0} onClick={() => act(true)}>تأكيد الدفع</button>
        <button className="btn ghost block" disabled={busy} onClick={() => act(false)}>رفض</button>
      </div>
    </div>
  );
}
