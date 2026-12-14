import { pool, tx } from '../db.js';
import { loadPriceList } from '../services/price-list.js';

/** Enters the tips list of 18/8/2026 (services/price-list.ts). Without `apply` it only shows what would change. */
const apply = process.argv[2] === 'apply';
class Preview extends Error {}
const print = (r: Awaited<ReturnType<typeof loadPriceList>>) => {
  console.log(r.changes.length ? (apply ? 'تم تنفيذ:' : 'سيتغير:') : 'كل القيم مطابقة للكشف، لا يوجد ما يتغير.');
  for (const x of r.changes) console.log(`  - ${x}`);
  if (r.notInList.length) { console.log('\nموجود عندك وليس في الكشف (لم يُمس):'); for (const x of r.notInList) console.log(`  - ${x}`); }
  if (!apply && r.changes.length) console.log('\nهذه معاينة فقط. للتنفيذ أضف كلمة apply إلى نفس الأمر.');
};
tx(async (c) => { const r = await loadPriceList(c); print(r); if (!apply) throw new Preview(); })
  .catch((e) => { if (!(e instanceof Preview)) { console.error(e.message); process.exitCode = 1; } })
  .finally(() => pool.end());
