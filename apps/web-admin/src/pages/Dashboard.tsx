import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ErrorBox, Field, fmtMoney, fmtNum, fmtPoints, Spinner, useLoad } from '@tf/web-common';
import { api } from '../lib';

/** FR-17: issued vs spent, per-scanner activity, outstanding liabilities, pending work. */
export function Dashboard() {
  const [range, setRange] = useState({ from: '', to: '' });
  const q = new URLSearchParams(Object.entries(range).filter(([, v]) => v)).toString();
  const r = useLoad(() => api.get(`/v1/admin/reports/summary${q ? `?${q}` : ''}`), [q]);
  if (r.loading && !r.data) return <Spinner />;
  if (r.error) return <ErrorBox error={r.error} />;
  const d = r.data;
  const t = d.totals;
  const cashRatioAvg = d.per_scanner.reduce((a: number, s: any) => a + s.cash_grants, 0) / Math.max(1, d.per_scanner.reduce((a: number, s: any) => a + s.grants, 0));
  return (
    <div className="stack">
      <div className="row between">
        <h1 style={{ margin: 0 }}>الرئيسية</h1>
        <div className="toolbar" style={{ margin: 0 }}>
          <Field label="من"><input type="date" value={range.from || d.from} onChange={(e) => setRange({ ...range, from: e.target.value })} /></Field>
          <Field label="إلى"><input type="date" value={range.to || d.to} onChange={(e) => setRange({ ...range, to: e.target.value })} /></Field>
        </div>
      </div>

      <div className="stats">
        <Link to="/drivers?status=pending" className="card stat"><span className="v">{d.pending.drivers}</span><span className="k">سائقون بانتظار المراجعة</span></Link>
        <Link to="/withdrawals" className="card stat"><span className="v">{d.pending.withdrawals}</span><span className="k">طلبات سحب مفتوحة</span></Link>
        <Link to="/flagged" className="card stat"><span className="v">{d.pending.flagged}</span><span className="k">أحداث للمراجعة</span></Link>
        <Link to="/alerts" className="card stat"><span className="v">{d.pending.alerts}</span><span className="k">تنبيهات احتيال</span></Link>
      </div>

      <div className="grid-2">
        <div className="card">
          <h2>الحركة في الفترة</h2>
          <dl className="kv">
            <dt>نقاط ممنوحة</dt><dd>{fmtPoints(t.issued_points)}</dd>
            <dt>نقاط مصروفة</dt><dd>{fmtPoints(t.spent_points)}</dd>
            <dt>نقدي ممنوح</dt><dd>{fmtMoney(t.issued_cash_minor)}</dd>
            <dt>نقدي مصروف في الاستراحة</dt><dd>{fmtMoney(t.spent_cash_minor)}</dd>
            <dt>سحوبات مدفوعة</dt><dd>{fmtMoney(t.paid_out_minor)}</dd>
          </dl>
        </div>
        <div className="card">
          <h2>الالتزامات الحالية</h2>
          <dl className="kv">
            <dt>نقاط في محافظ السائقين</dt><dd>{fmtPoints(d.liabilities.points_outstanding)}</dd>
            <dt>نقدي في محافظ السائقين</dt><dd>{fmtMoney(d.liabilities.cash_outstanding_minor)}</dd>
            <dt>محجوز لطلبات سحب</dt><dd>{fmtMoney(d.liabilities.cash_held_for_withdrawals_minor)}</dd>
          </dl>
        </div>
      </div>

      <div className="card">
        <h2>نشاط الماسحين</h2>
        <p className="muted small">نسبة المنح النقدي المرتفعة مقارنة بالمتوسط ({fmtNum(Math.round(cashRatioAvg * 100))}٪) قد تعني ادعاء ركاب غير حقيقيين.</p>
        <div className="table-wrap">
          <table>
            <thead><tr><th>الموظف</th><th className="num">مكافآت</th><th className="num">منها نقدي</th><th className="num">نسبة النقدي</th><th className="num">نقاط</th><th className="num">نقدي</th><th className="num">بدون إنترنت</th></tr></thead>
            <tbody>
              {d.per_scanner.map((s: any) => {
                const ratio = s.grants ? s.cash_grants / s.grants : 0;
                return (
                  <tr key={s.id}>
                    <td>{s.name}</td><td className="num">{s.grants}</td><td className="num">{s.cash_grants}</td>
                    <td className="num" style={{ color: ratio > cashRatioAvg + 0.3 ? 'var(--danger)' : undefined, fontWeight: ratio > cashRatioAvg + 0.3 ? 700 : 400 }}>{Math.round(ratio * 100)}%</td>
                    <td className="num">{fmtNum(s.points)}</td><td className="num">{fmtMoney(s.cash_minor)}</td><td className="num">{s.offline_grants}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      <div className="card">
        <h2>يومياً</h2>
        <div className="table-wrap">
          <table>
            <thead><tr><th>اليوم</th><th className="num">نقاط ممنوحة</th><th className="num">نقاط مصروفة</th><th className="num">نقدي ممنوح</th><th className="num">نقدي مصروف</th></tr></thead>
            <tbody>
              {d.daily.map((x: any) => (
                <tr key={x.day}><td>{x.day}</td><td className="num">{fmtNum(x.issued_points)}</td><td className="num">{fmtNum(x.spent_points)}</td>
                  <td className="num">{fmtMoney(x.issued_cash_minor)}</td><td className="num">{fmtMoney(x.spent_cash_minor)}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
