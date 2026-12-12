import { useState } from 'react';
import { KeyRound, QrCode } from 'lucide-react';
import { Field, ic, Logo, Notice } from '@tf/web-common';
import { device } from '../lib/session';
import { Camera } from './Camera';

/** Pairing payload shown as a QR in the admin console when a scanner device is created. */
const PAIR = /^tf-device:v1:([0-9a-fA-F-]{36}):([A-Za-z0-9_-]{16,})$/;

/** One-time device setup: scan the pairing QR from the admin console (or type the values). */
export function Setup({ onDone }: { onDone: () => void }) {
  const [mode, setMode] = useState<'scan' | 'manual'>('scan');
  const [id, setId] = useState('');
  const [secret, setSecret] = useState('');
  const [bad, setBad] = useState(false);
  const save = (device_id: string, device_secret: string) => { device.set({ device_id: device_id.trim(), device_secret: device_secret.trim() }); onDone(); };

  return (
    <div className="auth">
      <div className="card">
        <Logo className="auth-logo" />
        <h2>ربط جهاز الكاشير</h2>
        <p className="lead">من لوحة الإدارة افتح «الموظفون والأجهزة» وأنشئ جهازاً جديداً، ثم امسح رمز الربط الذي يظهر. يتم هذا مرة واحدة لكل جهاز.</p>
        <div className="seg" style={{ display: 'flex', marginBottom: '1rem' }}>
          <button type="button" className={mode === 'scan' ? 'on' : ''} style={{ flex: 1 }} onClick={() => setMode('scan')}><QrCode {...ic} /> مسح رمز الربط</button>
          <button type="button" className={mode === 'manual' ? 'on' : ''} style={{ flex: 1 }} onClick={() => setMode('manual')}><KeyRound {...ic} /> إدخال يدوي</button>
        </div>
        {mode === 'scan' ? (
          <>
            <Camera paused={false} hint="وجّه الكاميرا إلى رمز الربط في لوحة الإدارة" onCode={(t) => {
              const m = PAIR.exec(t.trim());
              if (m) save(m[1]!, m[2]!); else setBad(true);
            }} />
            {bad && <Notice kind="warn">هذا ليس رمز ربط جهاز. امسح الرمز الظاهر في لوحة الإدارة بعد إنشاء الجهاز.</Notice>}
          </>
        ) : (
          <form onSubmit={(e) => { e.preventDefault(); save(id, secret); }}>
            <Field label="معرّف الجهاز"><input className="ltr" style={{ width: '100%' }} value={id} onChange={(e) => setId(e.target.value)} required pattern="[0-9a-fA-F\-]{36}" /></Field>
            <Field label="الرمز السري"><input className="ltr" style={{ width: '100%' }} value={secret} onChange={(e) => setSecret(e.target.value)} required /></Field>
            <button className="btn block">ربط الجهاز</button>
          </form>
        )}
      </div>
    </div>
  );
}
