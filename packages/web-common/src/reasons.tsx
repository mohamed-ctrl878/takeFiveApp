import { useEffect, useState } from 'react';

/** The administration's reasons for one place (GET /v1/scanner/reasons/:context). */
export interface ReasonChoices { options: string[]; allow_other: boolean }

export const OTHER_REASON = 'أخرى';

/**
 * A reason picked from the administration's list; «أخرى» opens a text box when the list allows it.
 * `onChange` gets the reason to send ('' while nothing valid is chosen).
 */
export function ReasonPicker({ choices, onChange, label = 'السبب', hint, id }: {
  choices: ReasonChoices | undefined; onChange: (reason: string) => void; label?: string; hint?: string; id?: string;
}) {
  const [picked, setPicked] = useState('');
  const [other, setOther] = useState('');
  const options = choices?.options ?? [];
  const allowOther = choices?.allow_other ?? false;
  // A reason the administration stopped meanwhile is dropped.
  const valid = picked === OTHER_REASON ? allowOther : options.includes(picked);
  const reason = !valid ? '' : picked === OTHER_REASON ? (other.trim().length >= 3 ? other.trim() : '') : picked;
  useEffect(() => { onChange(reason); }, [reason]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!choices) return <div className="muted small">جارٍ تحميل الأسباب…</div>;
  if (!options.length && !allowOther) return <div className="notice warn">لم تضف الإدارة أسباباً لهذا الإجراء بعد.</div>;
  return (
    <div className="stack" style={{ gap: '.4rem' }}>
      <label className="field">
        <span className="field-label">{label}</span>
        <select id={id} value={valid ? picked : ''} onChange={(e) => setPicked(e.target.value)}>
          <option value="" disabled>اختر السبب</option>
          {options.map((o) => <option key={o} value={o}>{o}</option>)}
          {allowOther && <option value={OTHER_REASON}>{OTHER_REASON}… (اكتب السبب)</option>}
        </select>
        {hint && <span className="field-hint">{hint}</span>}
      </label>
      {valid && picked === OTHER_REASON && (
        <label className="field">
          <span className="field-label">اكتب السبب</span>
          <input value={other} maxLength={300} autoFocus onChange={(e) => setOther(e.target.value)} placeholder="ثلاثة أحرف على الأقل" />
        </label>
      )}
    </div>
  );
}
