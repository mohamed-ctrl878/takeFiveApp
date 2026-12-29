import { ChefHat } from 'lucide-react';
import { Empty, fmtNum, ic } from '@tf/web-common';

/** One item's part in a material's use, as the reports return it (see ItemUse in the API). */
export interface ItemUse {
  item_id: string; name_ar: string; units: number; recipe_per_unit: number; expected: number;
  used: number | null; used_per_unit: number | null; diff: number | null; diff_pct: number | null; exact: boolean;
}
interface Mat { material_id: string; name_ar: string; measure: string; unit_ar: string; by_item?: ItemUse[] | null }

/** A recipe amount for one unit: grams for a material counted by weight. */
const perUnit = (q: number | null, m: Mat) => (q === null ? '—' : m.measure === 'weight' ? `${fmtNum(q)} جم` : `${fmtNum(q)} ${m.unit_ar}`);
const total = (q: number | null, m: Mat) => (q === null ? '—' : m.measure === 'weight' ? `${fmtNum(q)} كجم` : `${fmtNum(q)} ${m.unit_ar}`);

/** Under a material's expected use: which items it comes from («شاي × 40»). */
export function FromItems({ items }: { items?: ItemUse[] | null }) {
  if (!items?.length) return null;
  return <div className="muted small">من: {items.map((i) => `${i.name_ar} × ${fmtNum(i.units)}`).join('، ')}</div>;
}

/**
 * Each item against its recipe: for every material in it, what one unit should take and what it really took.
 * The count is per material, so when a material goes into several items its real use is split over them by what each
 * should have used: those rows are an estimate. A material in one item only is measured exactly.
 */
export function ByProduct({ materials, pct }: { materials: Mat[]; pct: number }) {
  const items = new Map<string, { name: string; units: number; rows: { m: Mat; u: ItemUse }[] }>();
  for (const m of materials) {
    for (const u of m.by_item ?? []) {
      const it = items.get(u.item_id) ?? { name: u.name_ar, units: u.units, rows: [] };
      it.rows.push({ m, u });
      items.set(u.item_id, it);
    }
  }
  const list = [...items.entries()].sort((a, b) => b[1].units - a[1].units);
  return (
    <div className="card" data-testid="by-product">
      <div className="card-head"><h2><ChefHat {...ic} />كل صنف مقابل وصفته</h2></div>
      <p className="muted small" style={{ marginTop: 0 }}>
        لكل صنف: كم المفروض تأخذ الوحدة الواحدة من كل خامة حسب الوصفة، وكم أخذت فعلاً حسب الجرد.
        الجرد يكون للخامة كلها، فإذا دخلت الخامة في أكثر من صنف يُقسَّم استهلاكها الفعلي عليها بنسبة ما يجب أن يأخذه كل صنف، ويظهر بجانبه «تقديري».
        الخامة التي تدخل في صنف واحد فقط يكون رقمها «دقيق».
      </p>
      {!list.length ? <Empty>لا توجد مبيعات لأصناف لها وصفة في هذه المدة</Empty> : (
        <div className="table-wrap" tabIndex={0} role="region" aria-label="كل صنف مقابل وصفته"><table>
          <thead><tr>
            <th>الصنف</th><th>الخامة</th><th>الوصفة للوحدة</th><th>الفعلي للوحدة</th>
            <th>المفروض للكل</th><th>الفعلي للكل</th><th>الفرق</th><th>الدقة</th>
          </tr></thead>
          <tbody>{list.flatMap(([id, it]) => it.rows.map(({ m, u }, i) => {
            const over = u.diff !== null && u.diff > 0 && pct > 0 && (u.diff_pct === null || u.diff_pct > pct);
            return (
              <tr key={`${id}:${m.material_id}`} data-testid={`by-product-${it.name}-${m.name_ar}`}>
                {i === 0 && <td rowSpan={it.rows.length}><b>{it.name}</b><div className="muted small">{fmtNum(it.units)} وحدة</div></td>}
                <td>{m.name_ar}</td>
                <td>{perUnit(u.recipe_per_unit, m)}</td>
                <td><b style={{ color: over ? 'var(--red)' : undefined }}>{perUnit(u.used_per_unit, m)}</b></td>
                <td>{total(u.expected, m)}</td>
                <td>{total(u.used, m)}</td>
                <td>{u.diff === null ? <span className="muted small">يحتاج جرداً</span> : (
                  <b style={{ color: over ? 'var(--red)' : undefined }}>
                    {u.diff > 0 ? '+' : ''}{total(u.diff, m)}{u.diff_pct !== null && ` (${u.diff > 0 ? '+' : ''}${fmtNum(u.diff_pct)}٪)`}
                  </b>
                )}</td>
                <td>{u.used === null ? '—' : u.exact ? <span className="small">دقيق</span> : <span className="muted small">تقديري</span>}</td>
              </tr>
            );
          }))}</tbody>
        </table></div>
      )}
    </div>
  );
}
