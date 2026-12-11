import { useState } from 'react';
import { Field } from '@tf/web-common';
import { device } from '../lib/session';

/** One-time device setup with the id and secret shown in the admin console. */
export function Setup({ onDone }: { onDone: () => void }) {
  const [id, setId] = useState('');
  const [secret, setSecret] = useState('');
  return (
    <div className="app">
      <header className="topbar"><h1>إعداد جهاز المسح</h1></header>
      <main>
        <form className="card" onSubmit={(e) => { e.preventDefault(); device.set({ device_id: id.trim(), device_secret: secret.trim() }); onDone(); }}>
          <p className="muted">أدخل معرّف الجهاز والرمز السري من لوحة الإدارة (الأجهزة ← جهاز جديد). يتم ذلك مرة واحدة لكل جهاز.</p>
          <Field label="معرّف الجهاز"><input className="ltr" style={{ width: '100%' }} value={id} onChange={(e) => setId(e.target.value)} required pattern="[0-9a-fA-F-]{36}" /></Field>
          <Field label="الرمز السري"><input className="ltr" style={{ width: '100%' }} value={secret} onChange={(e) => setSecret(e.target.value)} required /></Field>
          <button className="btn block">حفظ</button>
        </form>
      </main>
    </div>
  );
}
