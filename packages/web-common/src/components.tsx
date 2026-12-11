import { useState, type ReactNode } from 'react';
import { errorText } from './errors-ar.js';
import { statusText } from './format.js';

export function ErrorBox({ error }: { error: unknown }) {
  if (!error) return null;
  return <div className="alert error" role="alert">{errorText(error)}</div>;
}

export function Spinner({ label = 'جارٍ التحميل…' }: { label?: string }) {
  return <div className="spinner" aria-live="polite"><span className="dot" />{label}</div>;
}

export function Badge({ status }: { status: string }) {
  return <span className={`badge s-${status}`}>{statusText(status)}</span>;
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {hint && <span className="field-hint">{hint}</span>}
    </label>
  );
}

/** Button that runs an async action, shows busy state and errors. */
export function ActionButton({ onClick, children, className = 'btn', confirm, disabled }: {
  onClick: () => Promise<unknown> | unknown; children: ReactNode; className?: string; confirm?: string; disabled?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>();
  return (
    <span className="action">
      <button type="button" className={className} disabled={busy || disabled} onClick={async () => {
        if (confirm && !window.confirm(confirm)) return;
        setBusy(true); setErr(undefined);
        try { await onClick(); } catch (e) { setErr(e); } finally { setBusy(false); }
      }}>{busy ? '…' : children}</button>
      {err ? <span className="inline-error">{errorText(err)}</span> : null}
    </span>
  );
}

export function Empty({ children = 'لا توجد بيانات' }: { children?: ReactNode }) {
  return <p className="empty">{children}</p>;
}
