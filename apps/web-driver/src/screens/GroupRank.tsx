import { useState } from 'react';
import { Medal, Trophy } from 'lucide-react';
import { fmtNum, ic, useLive, useLoad } from '@tf/web-common';
import { api } from '../lib';

interface Rank {
  month: string | null;
  /** What the administration lets the app show: the driver's own place, the top list. */
  show: { me: boolean; list: boolean };
  drivers: number;
  top: { place: number; name: string; count: number; me: boolean }[];
  me: { place: number; count: number } | null;
  /** With more than one branch: the ranking can be for one branch. */
  branches: { id: string; name: string }[];
}

const MEDAL = ['#d4a017', '#9aa3ad', '#b0703c'];
const monthAr = (m: string) => new Intl.DateTimeFormat('ar-EG', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(Date.parse(`${m}-01T00:00:00Z`));

/** Drivers only: this month's ranking by arrivals with passengers. */
export function GroupRank() {
  const [branch, setBranch] = useState('');
  const r = useLoad(() => api.get<Rank>(`/v1/driver/rank${branch ? `?branch_id=${branch}` : ''}`), [branch]);
  useLive(api.live, ['wallet'], r.reload, { delay: 800 }); // a reward changes the ranking
  useLive(api.live, ['view'], r.reload);
  const d = r.data;
  if (!d?.month || (!d.show.me && !d.show.list)) return null;
  const inTop = d.top.some((x) => x.me);
  return (
    <div className="card stack" style={{ gap: 8 }} data-testid="group-rank">
      <div className="row between">
        <b className="row" style={{ gap: 6 }}><Trophy {...ic} color="var(--red)" />ترتيب الوصول مع وفد</b>
        <span className="muted small">{monthAr(d.month)}</span>
      </div>
      {d.branches?.length > 0 && (
        <div className="seg" role="group" aria-label="الفرع" style={{ display: 'flex', flexWrap: 'wrap' }}>
          {[{ id: '', name: 'كل الفروع' }, ...d.branches].map((b) => (
            <button key={b.id} type="button" className={branch === b.id ? 'on' : ''} onClick={() => setBranch(b.id)}>{b.name}</button>
          ))}
        </div>
      )}
      {!d.show.me ? null : d.me ? (
        <div className="row" style={{ gap: 6 }}>
          <span>مركزك:</span><b style={{ fontSize: '1.3rem' }} className="nums">{fmtNum(d.me.place)}</b>
          <span className="muted small">من {fmtNum(d.drivers)} سائق · وصلت مع وفد {fmtNum(d.me.count)} مرة هذا الشهر</span>
        </div>
      ) : <div className="muted small">لم تصل مع وفد هذا الشهر بعد. كل وصول مع وفد يرفعك في الترتيب.</div>}
      {d.top.length > 0 && (
        <ol className="list" style={{ margin: 0, padding: 0 }}>
          {d.top.map((x, i) => (
            <li key={i} style={x.me ? { background: 'var(--navy-soft)', borderRadius: 8 } : undefined}>
              <span className="nums" style={{ width: 28, textAlign: 'center' }}><b>{fmtNum(x.place)}</b></span>
              {x.place <= 3 ? <Medal {...ic} style={{ color: MEDAL[x.place - 1] }} /> : <span style={{ width: 18 }} />}
              <span className="grow">{x.me ? <b>{x.name} (أنت)</b> : x.name}</span>
              <span className="amount nums">{fmtNum(x.count)}</span>
            </li>
          ))}
        </ol>
      )}
      {d.show.me && d.me && !inTop && <div className="muted small">أنت خارج العشرة الأوائل، استمر!</div>}
    </div>
  );
}
