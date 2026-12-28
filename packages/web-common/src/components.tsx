import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { AlertTriangle, CheckCircle2, Info, Inbox, XCircle } from 'lucide-react';
import { errorText } from './errors-ar.js';
import { statusText } from './format.js';
import { useLiveStatus, type Live } from './live.js';

export const ic = { className: 'i', 'aria-hidden': true } as const;

export function Logo({ className = 'logo' }: { className?: string }) {
  return <img src="/logo.webp" alt="Take 5" className={className} />;
}

export function ErrorBox({ error }: { error: unknown }) {
  if (!error) return null;
  return <div className="alert error" role="alert"><XCircle {...ic} /><span>{errorText(error)}</span></div>;
}

export function Notice({ kind = 'info', children }: { kind?: 'info' | 'ok' | 'warn' | 'error'; children: ReactNode }) {
  const I = kind === 'ok' ? CheckCircle2 : kind === 'warn' ? AlertTriangle : kind === 'error' ? XCircle : Info;
  return <div className={`alert ${kind}`} role={kind === 'error' ? 'alert' : 'status'}><I {...ic} /><div>{children}</div></div>;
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

export function PageHead({ title, sub, children }: { title: string; sub?: ReactNode; children?: ReactNode }) {
  return (
    <div className="page-head">
      <div><h1>{title}</h1>{sub && <p>{sub}</p>}</div>
      {children && <div className="row">{children}</div>}
    </div>
  );
}

export function Empty({ children = 'لا توجد بيانات', icon }: { children?: ReactNode; icon?: ReactNode }) {
  return <div className="empty">{icon ?? <Inbox {...ic} />}<span>{children}</span></div>;
}

// ───────── Dialogs and toasts (replace window.confirm / prompt / alert) ─────────

interface DialogReq {
  kind: 'confirm' | 'prompt';
  title: string;
  body?: ReactNode;
  confirmText: string;
  danger?: boolean;
  inputLabel?: string;
  inputType?: string;
  minLength?: number;
  /** The text the box starts with (editing a saved value). */
  initial?: string;
  resolve: (v: any) => void;
}
interface Toast { id: number; kind: 'ok' | 'error' | 'info'; text: string }

let dialog: DialogReq | null = null;
let toasts: Toast[] = [];
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };

/** In-app confirmation; resolves true/false. */
export function askConfirm(title: string, opts: { body?: ReactNode; confirmText?: string; danger?: boolean } = {}): Promise<boolean> {
  return new Promise((resolve) => {
    dialog = { kind: 'confirm', title, body: opts.body, confirmText: opts.confirmText ?? 'تأكيد', danger: opts.danger, resolve };
    emit();
  });
}

/** In-app text input; resolves the value or null when cancelled. */
export function askText(title: string, opts: { label?: string; type?: string; minLength?: number; confirmText?: string; body?: ReactNode; value?: string } = {}): Promise<string | null> {
  return new Promise((resolve) => {
    dialog = { kind: 'prompt', title, body: opts.body, inputLabel: opts.label, inputType: opts.type ?? 'text', minLength: opts.minLength ?? 1, confirmText: opts.confirmText ?? 'حفظ', initial: opts.value, resolve };
    emit();
  });
}

let toastSeq = 0;
export function toast(text: string, kind: Toast['kind'] = 'ok') {
  const t = { id: ++toastSeq, kind, text };
  toasts = [...toasts, t]; emit();
  setTimeout(() => { toasts = toasts.filter((x) => x.id !== t.id); emit(); }, kind === 'error' ? 6000 : 3500);
}

/** Mount once per app. */
/** True where WebCrypto, the camera and service workers are available (HTTPS or localhost). */
export const secureContextOk = () => typeof window !== 'undefined' && window.isSecureContext && !!globalThis.crypto?.subtle;

/** Full-page notice shown when the app is opened over plain http from another device. */
export function SecureContextNotice({ app }: { app: string }) {
  const https = typeof location !== 'undefined' ? `https://${location.host}${location.pathname}` : '';
  return (
    <div className="auth">
      <div className="card stack" style={{ maxWidth: 440 }}>
        <Logo className="auth-logo" />
        <h2>افتح {app} عبر رابط آمن (https)</h2>
        <p className="muted">هذا الرابط يبدأ بـ http، والمتصفح لا يسمح عليه بإنشاء مفتاح الأمان الخاص بالهاتف ولا باستخدام الكاميرا.</p>
        <p>افتح هذا الرابط بدلاً منه:</p>
        <a className="btn brand block ltr" href={https}>{https}</a>
        <p className="muted small">إن ظهر تحذير «الاتصال غير خاص»، اضغط «متقدم» ثم «المتابعة». يظهر التحذير مرة واحدة على هذا الهاتف.</p>
      </div>
    </div>
  );
}

export function UiHost() {
  useSyncExternalStore(subscribe, () => dialog);
  const list = useSyncExternalStore(subscribe, () => toasts);
  return (
    <>
      {dialog && <DialogView key={dialog.title + dialog.kind} d={dialog} />}
      <div className="toasts" aria-live="polite">
        {list.map((t) => {
          const I = t.kind === 'error' ? XCircle : t.kind === 'info' ? Info : CheckCircle2;
          return <div key={t.id} className={`toast ${t.kind}`}><I {...ic} />{t.text}</div>;
        })}
      </div>
    </>
  );
}

function DialogView({ d }: { d: DialogReq }) {
  const [value, setValue] = useState(d.initial ?? '');
  const close = (v: unknown) => { dialog = null; emit(); d.resolve(v); };
  const cancel = () => close(d.kind === 'confirm' ? false : null);
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') cancel(); };
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k);
  });
  const valid = d.kind === 'confirm' || value.trim().length >= (d.minLength ?? 1);
  return (
    <div className="modal-back" onClick={(e) => { if (e.target === e.currentTarget) cancel(); }}>
      <form className="modal" role="dialog" aria-modal="true" onSubmit={(e) => { e.preventDefault(); if (valid) close(d.kind === 'confirm' ? true : value); }}>
        <h2>{d.danger ? <AlertTriangle {...ic} color="var(--danger)" /> : null}{d.title}</h2>
        {d.body && <div className="muted">{d.body}</div>}
        {d.kind === 'prompt' && (
          <Field label={d.inputLabel ?? ''} hint={d.minLength && d.minLength > 1 ? `${d.minLength} أحرف على الأقل` : undefined}>
            <input autoFocus type={d.inputType} value={value} onChange={(e) => setValue(e.target.value)} />
          </Field>
        )}
        <div className="actions">
          <button type="button" className="btn ghost" onClick={cancel}>إلغاء</button>
          <button type="submit" autoFocus={d.kind === 'confirm'} className={`btn ${d.danger ? 'danger solid' : ''}`} disabled={!valid}>{d.confirmText}</button>
        </div>
      </form>
    </div>
  );
}

/** Button that runs an async action, shows busy state, optional in-app confirmation, and success toast. */
export function ActionButton({ onClick, children, className = 'btn', confirm, confirmBody, disabled, done }: {
  onClick: () => Promise<unknown> | unknown; children: ReactNode; className?: string;
  confirm?: string; confirmBody?: ReactNode; disabled?: boolean; done?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>();
  return (
    <span className="action">
      <button type="button" className={className} disabled={busy || disabled} onClick={async () => {
        if (confirm && !(await askConfirm(confirm, { body: confirmBody, danger: className.includes('danger') }))) return;
        setBusy(true); setErr(undefined);
        try { await onClick(); if (done) toast(done); } catch (e) { setErr(e); } finally { setBusy(false); }
      }}>{busy ? <span className="spinner" style={{ padding: 0 }}><span className="dot" style={{ width: 16, height: 16 }} /></span> : children}</button>
      {err ? <span className="inline-error">{errorText(err)}</span> : null}
    </span>
  );
}

/** Small "live / not connected" mark for the live connection. */
export function LiveDot({ live }: { live: Live }) {
  const on = useLiveStatus(live);
  return <span className={`live-dot ${on ? 'on' : ''}`} title={on ? 'متصل: التحديثات تظهر فوراً' : 'غير متصل بالتحديث الفوري'}>{on ? 'مباشر' : 'غير متصل'}</span>;
}
