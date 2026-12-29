import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Banknote, BarChart3, Coins, Flag, Gift, Landmark, ShieldAlert, ShoppingBag, Smartphone, UserCheck, Users, Wallet } from 'lucide-react';
import { Empty, ErrorBox, Field, fmtMoney, fmtNum, fmtPoints, ic, PageHead, Spinner, useLive, useLoad } from '@tf/web-common';
import { api } from '../lib';
import { BranchChoice } from '../BranchPick';

const shortDay = (d: string) => new Date(d).toLocaleDateString('ar-EG', { day: 'numeric', month: 'numeric' });

/** FR-17: issued vs spent, per-scanner activity, outstanding liabilities, pending work. */
export function Dashboard() {
  const [range, setRange] = useState({ from: '', to: '', branch_id: '' });
  const q = new URLSearchParams(Object.entries(range).filter(([, v]) => v)).toString();
  const r = useLoad(() => api.get(`/v1/admin/reports/summary${q ? `?${q}` : ''}`), [q]);
  useLive(api.live, [...['drivers', 'devices', 'withdrawals', 'grant_requests', 'flagged', 'alerts'], 'visits', 'orders', 'wallets'], r.reload, { delay: 1000 });
  if (r.loading && !r.data) return <Spinner />;
  if (r.error) return <ErrorBox error={r.error} />;
  const d = r.data;
  const t = d.totals;
  const p = d.pending;
  const grants = d.per_scanner.reduce((a: number, s: any) => a + s.grants, 0);
  const cashAvg = d.per_scanner.reduce((a: number, s: any) => a + s.cash_grants, 0) / Math.max(1, grants);
  const max = Math.max(1, ...d.daily.map((x: any) => Math.max(x.issued_points, x.spent_points)));
  const pendingTotal = p.drivers + p.devices + p.withdrawals + p.flagged + p.alerts;

  return (
    <div className="stack">
      <PageHead title="الرئيسية" sub={pendingTotal ? `لديك ${fmtNum(pendingTotal)} مهمة بانتظارك` : 'لا توجد مهام معلّقة.'}>
        <div className="toolbar" style={{ margin: 0 }}>
          <Field label="من"><input type="date" value={range.from || d.from} onChange={(e) => setRange({ ...range, from: e.target.value })} /></Field>
          <Field label="إلى"><input type="date" value={range.to || d.to} onChange={(e) => setRange({ ...range, to: e.target.value })} /></Field>
          <BranchChoice value={range.branch_id} onChange={(branch_id) => setRange({ ...range, branch_id })} all="كل الفروع" />
        </div>
      </PageHead>

      <div className="stats">
        <Kpi to="/drivers?status=pending" icon={<UserCheck {...ic} />} v={fmtNum(p.drivers)} k="طلبات تسجيل بانتظار المراجعة" hot={p.drivers > 0} />
        <Kpi to="/device-approvals" icon={<Smartphone {...ic} />} v={fmtNum(p.devices)} k="هواتف بانتظار الموافقة" hot={p.devices > 0} />
        <Kpi to="/withdrawals" icon={<Banknote {...ic} />} v={fmtNum(p.withdrawals)} k="طلبات سحب مفتوحة" hot={p.withdrawals > 0} />
        <Kpi to="/flagged" icon={<Flag {...ic} />} v={fmtNum(p.flagged)} k="أحداث للمراجعة" hot={p.flagged > 0} />
        <Kpi to="/alerts" icon={<ShieldAlert {...ic} />} v={fmtNum(p.alerts)} k="تنبيهات احتيال" hot={p.alerts > 0} />
      </div>

      <div className="stats">
        <Kpi icon={<Gift {...ic} />} v={fmtPoints(t.issued_points)} k="نقاط ممنوحة" />
        <Kpi icon={<ShoppingBag {...ic} />} v={fmtPoints(t.spent_points)} k="نقاط مصروفة في الاستراحة" />
        <Kpi icon={<Coins {...ic} />} v={fmtMoney(t.issued_cash_minor)} k="نقدي ممنوح" />
        <Kpi icon={<Landmark {...ic} />} v={fmtMoney(t.paid_out_minor)} k="سحوبات مدفوعة" />
      </div>

      <div className="grid-2">
        <div className="card">
          <div className="card-head"><h2><BarChart3 {...ic} />النقاط يومياً</h2><div className="legend"><span className="a">ممنوحة</span><span className="b">مصروفة</span></div></div>
          {!d.daily.length ? <Empty>لا توجد حركة في هذه الفترة</Empty> : (
            <div className="chart" role="img" aria-label="رسم النقاط الممنوحة والمصروفة يومياً">
              {d.daily.slice(-21).map((x: any) => (
                <div className="col" key={x.day} title={`${x.day}: ممنوحة ${x.issued_points} · مصروفة ${x.spent_points}`}>
                  <div className="bars">
                    <div className="bar a" style={{ height: `${(x.issued_points / max) * 100}%` }} />
                    <div className="bar b" style={{ height: `${(x.spent_points / max) * 100}%` }} />
                  </div>
                  <span className="lbl">{shortDay(x.day)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="card">
          <div className="card-head"><h2><Wallet {...ic} />الالتزامات الحالية</h2></div>
          <p className="muted small" style={{ marginTop: 0 }}>{d.branch_id ? 'ما يستطيع السائقون صرفه في هذا الفرع الآن (ومنه ما يُصرف في فروع أخرى أيضاً).' : 'ما تدين به الاستراحة للسائقين الآن.'}</p>
          <dl className="kv">
            <dt>نقاط في محافظ السائقين</dt><dd>{fmtPoints(d.liabilities.points_outstanding)}</dd>
            <dt>نقدي في محافظ السائقين</dt><dd>{fmtMoney(d.liabilities.cash_outstanding_minor)}</dd>
            <dt>محجوز لطلبات سحب</dt><dd>{fmtMoney(d.liabilities.cash_held_for_withdrawals_minor)}</dd>
            <dt>نقدي مصروف في الاستراحة (الفترة)</dt><dd>{fmtMoney(t.spent_cash_minor)}</dd>
          </dl>
        </div>
      </div>

      <div className="card">
        <div className="card-head">
          <h2><Users {...ic} />نشاط الكاشير</h2>
          <span className="muted small">متوسط نسبة المنح النقدي: <b>{fmtNum(Math.round(cashAvg * 100))}٪</b></span>
        </div>
        <p className="muted small" style={{ marginTop: 0 }}>النسبة المظللة بالأحمر أعلى من المتوسط بوضوح، وقد تعني ادعاء ركاب غير حقيقيين.</p>
        {!d.per_scanner.length ? <Empty>لا يوجد نشاط</Empty> : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>الموظف</th><th className="num">مكافآت</th><th>نسبة النقدي</th><th className="num">نقاط</th><th className="num">نقدي</th><th className="num">بدون إنترنت</th></tr></thead>
              <tbody>
                {d.per_scanner.map((s: any) => {
                  const ratio = s.grants ? s.cash_grants / s.grants : 0;
                  const hot = s.grants >= 5 && ratio > cashAvg + 0.25;
                  return (
                    <tr key={s.id}>
                      <td><b>{s.name}</b></td><td className="num">{fmtNum(s.grants)}</td>
                      <td><div className="row" style={{ flexWrap: 'nowrap' }}><div className={`meter grow ${hot ? 'hot' : ''}`}><div style={{ width: `${ratio * 100}%` }} /></div>
                        <b className="nums" style={{ color: hot ? 'var(--red)' : undefined, minWidth: 40 }}>{fmtNum(Math.round(ratio * 100))}٪</b></div></td>
                      <td className="num">{fmtNum(s.points)}</td><td className="num">{fmtMoney(s.cash_minor)}</td><td className="num">{fmtNum(s.offline_grants)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

function Kpi({ icon, v, k, to, hot }: { icon: React.ReactNode; v: React.ReactNode; k: string; to?: string; hot?: boolean }) {
  const body = <><span className="ic">{icon}</span><span><span className="v">{v}</span><span className="k">{k}</span></span></>;
  return to ? <Link to={to} className={`card stat ${hot ? 'hot' : ''}`}>{body}</Link> : <div className={`card stat ${hot ? 'hot' : ''}`}>{body}</div>;
}
