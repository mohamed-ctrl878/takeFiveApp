import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { call, testPhone } from '../lib/api.js';
import {
  adminSignIn, btn, cashierSignIn, confirmModal, DESKTOP, driverQr, expectCleanScreen, openApp, PHONE, problems, qrImage, showToCamera, touch,
} from '../lib/browser.js';
import { loadState, TARGET, URLS, type RunState } from '../lib/env.js';

/**
 * One real day at the rest stop, in the built apps, with the camera fed by the test:
 *   a driver signs up on the phone → the admin approves → the gate cashier scans the driver's QR and records the arrival
 *   (points + meal) → the driver sees the meal at once → the kitchen scans and hands the meal out → the driver's meal is
 *   used up → the admin sees the arrival in the flow analysis. Then every admin screen on desktop and phone, with an
 *   accessibility scan (non-functional).
 */
test.describe.configure({ mode: 'serial' });

let s: RunState;
let REASON: string;
/** A real 64×40 picture (a checkerboard), so the browser really decodes and shrinks it. */
const LICENSE_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAEAAAAAoCAIAAADBrGu+AAAAV0lEQVR42u3XMQ0AIAwEQJQwowl1yEEOEjBQpi4QLvnxh970aVmzhal9hLmtXwAAAAAAUoBXDj31AQAAAAByAEsMAAAA4B+wxAAAAAD+AUsMAAAA8CVgA9rA2NM4fVavAAAAAElFTkSuQmCC', 'base64');
let admin: Page, driver: Page, gate: Page, kitchen: Page;
/** Money as the apps show it (Arabic digits). */
const money = (pounds: number) => `${new Intl.NumberFormat('ar-EG', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(pounds)} ج.م`;
/** Approves a request row and waits for the server's answer: leaving the page earlier would cancel the request. */
async function approveGrant(row: ReturnType<Page['locator']>) {
  const answer = admin.waitForResponse((r) => /\/v1\/admin\/grant-requests\/[^/]+\/approve$/.test(r.url()));
  await row.getByRole('button', { name: 'موافقة' }).click();
  await confirmModal(admin, 'تأكيد');
  expect((await answer).ok(), 'the approval was saved').toBe(true);
}
/** A QR the server has not seen yet: each scan ends the QR it read. */
async function freshQr() {
  const fresh = btn(driver, 'رمز جديد');
  if (await fresh.isVisible()) await fresh.click();
  await driver.waitForTimeout(500);
  return driverQr(driver);
}

test.beforeAll(async ({ browser }) => {
  s = loadState();
  REASON = `سبب E2E ${s.seed.run}`;
  admin = await openApp(browser, 'admin', URLS.admin, DESKTOP);
  driver = await openApp(browser, 'driver', URLS.driver, PHONE);
});
test.afterAll(async () => {
  for (const p of [admin, driver, gate, kitchen]) await p?.context().close();
});

test('admin signs in with password and authenticator code', async () => {
  await adminSignIn(admin, s.seed.email, s.seed.password, s.seed.totp_secret);
});

test('driver signs up on the phone with a sign-in code', async () => {
  await driver.getByLabel('رقم الهاتف').fill(s.driver.phone);
  await btn(driver, 'متابعة').click();
  const code = await driver.locator('.ltr').filter({ hasText: /^\d{6}$/ }).first().innerText();
  await driver.getByLabel('رمز التحقق').fill(code);
  await btn(driver, 'دخول').click();
  await btn(driver, /سائق/).first().click();
  // The license photo first, from the gallery: shrunk in the browser, uploaded at once and read.
  await driver.locator('input[type="file"]:not([capture])').setInputFiles({ name: 'license.png', mimeType: 'image/png', buffer: LICENSE_PNG });
  await expect(driver.getByRole('img', { name: 'صورة الرخصة' })).toBeVisible();
  if (TARGET === 'ci') {
    // The CI stack reads with a fixed answer: the empty fields fill themselves.
    await expect(driver.getByTestId('license-read')).toContainText('تمت قراءة الرخصة وملء');
    await expect(driver.getByLabel('رقم رخصة القيادة')).toHaveValue('RL-204816');
    await expect(driver.getByLabel('الرقم القومي')).toHaveValue('29001011234567');
  }
  // The driver corrects what was read (here: types the test's own details over it).
  await driver.getByLabel('الاسم بالكامل').fill(s.driver.name);
  await driver.getByLabel('رقم رخصة القيادة').fill(s.driver.license);
  await driver.getByLabel('الرقم القومي').fill('');
  await driver.getByLabel('رقم لوحة المركبة').fill(s.driver.plate);
  await btn(driver, 'إرسال للمراجعة').click();
  await expect(driver.getByText('طلبك قيد المراجعة')).toBeVisible();
});

test('admin approves the driver; the driver gets a QR code', async () => {
  if (TARGET === 'ci') {
    // The driver page shows what the photo said beside what was typed.
    const [d] = await call<any[]>(s.token, 'GET', `/v1/admin/drivers?q=${encodeURIComponent(s.driver.name)}`);
    await admin.goto(`${URLS.admin}/drivers/${d.id}`);
    const card = admin.getByTestId('license-read');
    await expect(card).toContainText('مقروء من صورة الرخصة');
    await expect(card).toContainText('مختلف عما كتبه');
  }
  await admin.goto(URLS.admin + '/drivers');
  const row = admin.locator('tr', { hasText: s.driver.name });
  await row.getByRole('button', { name: 'قبول' }).click();
  await confirmModal(admin, 'قبول');
  await expect(row).toHaveCount(0);
  // The approval reaches the phone live; the refresh button is only a fallback if it did not.
  const qr = driver.locator('.qr-frame canvas');
  const live = await qr.waitFor({ timeout: 10_000 }).then(() => true, () => false);
  if (!live) await btn(driver, 'تحديث الحالة').click();
  await expect(qr).toBeVisible();
  if (!live) test.info().annotations.push({ type: 'warning', description: 'approval did not reach the driver live; needed a refresh' });
  await touch(driver);
});

test('gate cashier pairs the device by camera and signs in', async ({ browser }) => {
  gate = await openApp(browser, 'gate', URLS.cashier, PHONE);
  await cashierSignIn(gate, s.gate);
});

test('admin sets the extra points allowed without approval and adds a reason for the gate', async () => {
  await admin.goto(URLS.admin + '/limits');
  const limit = admin.getByLabel(`نقاط زيادة ${s.vehicle.name}`);
  await expect(limit).toBeVisible();
  if ((await limit.inputValue()) !== '10') { // the test vehicle is kept between runs: it may already be 10
    await limit.fill('10');
    const saved = admin.waitForResponse((r) => r.url().includes('/v1/admin/vehicle-classes/') && r.request().method() === 'PATCH');
    await admin.getByTestId('limits-points').getByRole('row', { name: new RegExp(s.vehicle.name) }).getByRole('button', { name: 'حفظ' }).click();
    expect((await saved).ok()).toBe(true);
  }
  const list = admin.getByTestId('reasons-reward_extra');
  await list.getByRole('textbox').fill(REASON);
  await list.getByRole('button', { name: 'إضافة' }).click();
  await expect(list).toContainText(REASON);
});

test('gate scans the driver: arrival alone gives points and the meal; extra above the limit goes for approval', async () => {
  await showToCamera(gate, await driverQr(driver));
  await btn(gate, 'لا، السائق وحده').waitFor();
  await showToCamera(gate, null);
  await btn(gate, 'لا، السائق وحده').click();
  await btn(gate, new RegExp(s.vehicle.name)).click();
  await btn(gate, 'إضافة زيادة على المكافأة').click();
  await gate.getByLabel('نقاط زيادة').fill('15'); // 10 at once, 5 to the administration
  await gate.getByLabel('سبب الزيادة').selectOption(REASON);
  await expect(gate.getByTestId('reward-extra')).toContainText('يُرسل للإدارة للموافقة');
  await btn(gate, 'تأكيد', true).click();
  await expect(gate.getByText(/تم منح/).first()).toBeVisible();
  await expect(gate.getByText(/للإدارة للموافقة/).first()).toBeVisible();
  await expect(gate.getByText(new RegExp(s.food.kindName)).first()).toBeVisible();
});

test('admin sees the extra above the limit with its reason and approves it', async () => {
  await admin.goto(URLS.admin + '/grant-requests');
  const row = admin.locator('tr', { hasText: REASON }).filter({ hasText: 'زيادة فوق الحد' });
  await expect(row).toContainText(s.driver.name);
  await approveGrant(row);
  // Leave the shared reason list as it was (the staging server keeps its data).
  await admin.goto(URLS.admin + '/limits');
  await admin.getByTestId('reasons-reward_extra').locator('li', { hasText: REASON }).getByRole('button', { name: 'إيقاف' }).click();
});

/** A food card of the driver app: its text, or no card at all when the administration hides food from the app. */
const expectMeal = (card: Locator, text: string) => (s.view.food ? expect(card).toContainText(text, { timeout: 15_000 }) : expect(card).toHaveCount(0));

test('driver sees the meal at once, without reloading', async () => {
  const meal = driver.locator('.card', { hasText: 'وجبتك' });
  if (!s.view.food) { await expect(meal).toHaveCount(0); return; } // the administration hides food from the app
  await expect(meal).toContainText(s.food.kindName);
  await expect(meal).toContainText(/صالحة حتى/);
});

test('kitchen cashier scans the driver and hands out the meal', async ({ browser }) => {
  kitchen = await openApp(browser, 'kitchen', URLS.cashier, PHONE);
  await cashierSignIn(kitchen, s.kitchen);
  const fresh = btn(driver, 'رمز جديد');
  if (await fresh.isVisible()) await fresh.click();
  await driver.waitForTimeout(500);
  await showToCamera(kitchen, await driverQr(driver));
  await expect(kitchen.getByText(s.driver.name).first()).toBeVisible();
  await showToCamera(kitchen, null);
  // The meal is filled in already: one of the item for each kind in the wallet.
  await expect(kitchen.locator('.item-row', { hasText: s.food.itemName })).toBeVisible();
  await btn(kitchen, 'صرف', true).click();
  await expect(btn(kitchen, 'العميل التالي')).toBeVisible();
  // The receipt prints once the fonts and logo are ready, a moment after the screen changes.
  await expect.poll(() => kitchen.evaluate(() => (window as any).__prints)).toBeGreaterThan(0);
});

test('admin sees what left the kitchen today: the item, who got it and who gave it', async () => {
  await admin.goto(URLS.admin + '/consumption');
  await expect(admin.getByTestId('consumption-items')).toContainText(s.food.itemName);
  const line = admin.getByTestId('consumption-lines').locator('tr', { hasText: s.food.itemName }).first();
  await expect(line).toContainText(s.driver.name);
  await expect(line).toContainText('من الوجبة');
  await expect(admin.getByTestId('consumption-cashiers')).toContainText(s.kitchen.name);
  // The other counter's filter hides it; «الكل» brings it back.
  const filters = admin.getByTestId('consumption-filters');
  const food = await admin.getByTestId('consumption-items').locator('tr', { hasText: s.food.itemName }).first().innerText();
  await filters.getByRole('button', { name: food.includes('الطعام') ? 'المشروبات' : 'الطعام', exact: true }).click();
  await expect(admin.getByTestId('consumption-lines').locator('tr', { hasText: s.food.itemName })).toHaveCount(0);
  await filters.getByRole('button', { name: 'الكل', exact: true }).click();
  await expect(admin.getByTestId('consumption-items')).toContainText(s.food.itemName);
});

test('driver\'s meal is used up, live', async () => {
  await expect.poll(async () => (await driver.locator('.card', { hasText: 'وجبتك' }).allInnerTexts()).join(' ').includes(s.food.kindName), { timeout: 15_000 }).toBe(false);
});

test('the gate serves a driver without phone: phone number, name and photo, confirm, then the usual reward', async () => {
  const card = driver.getByTestId('cashier-pin');
  await card.getByRole('button', { name: /وضع رقم|تغيير/ }).click();
  const dlg = driver.getByRole('dialog', { name: 'الرقم السري للكاشير' });
  if (await dlg.getByLabel('الرقم الحالي').isVisible()) await dlg.getByLabel('الرقم الحالي').fill('4826'); // a rerun on the same driver
  await dlg.getByLabel('الرقم الجديد', { exact: true }).fill('4826');
  await dlg.getByLabel('أعد كتابة الرقم الجديد').fill('4826');
  await dlg.getByRole('button', { name: 'حفظ' }).click();
  await expect(card).toContainText('اكتبه بنفسك عند الكاشير');

  await btn(gate, 'سائق بدون هاتف أو كارت').click();
  await gate.getByLabel('رقم هاتف السائق').fill(s.driver.phone);
  await btn(gate, 'بحث').click();
  await expect(gate.getByTestId('no-phone-person')).toContainText(s.driver.name);
  await btn(gate, 'تأكيد، هذا هو').click();
  await expect(gate.getByText('خدمة بدون هاتف (بحث برقم الهاتف)')).toBeVisible();
  await expect(gate.getByText(s.driver.name).first()).toBeVisible();
  await expect(btn(gate, 'بيع من الاستراحة')).toHaveCount(0); // only giving without the phone
  await btn(gate, 'إنهاء').click();
  const mine = await call<any[]>(s.token, 'GET', '/v1/admin/identify-requests?method=direct');
  expect(mine.some((r) => r.driver_name === s.driver.name)).toBe(true);
});

test('admin sees the service without phone in its list', async () => {
  await admin.goto(`${URLS.admin}/identify-requests`);
  await admin.getByLabel('الحالة').selectOption('all');
  await expect(admin.locator('tr', { hasText: s.driver.name }).first()).toContainText('مباشرة من الكاشير');
});

test('admin: the arrival shows in the flow analysis for this driver (100% alone)', async () => {
  await admin.goto(URLS.admin + '/analytics?period=today');
  await admin.getByLabel('السائقون (واحد أو مجموعة)').fill(s.driver.name);
  await admin.getByRole('button', { name: new RegExp(s.driver.name) }).click();
  await expect(admin.locator('[role="img"][aria-label="معه ركاب ٠٪، فارغ ١٠٠٪"]')).toBeVisible();
});

test('admin: the ranking has two tables, with a group and alone; the driver is in the alone one', async () => {
  await admin.goto(URLS.admin + '/activity?tab=rank&period=today');
  await expect(admin.getByTestId('rank-with_passengers')).toContainText('وصلوا ومعهم وفد');
  await expect(admin.getByTestId('rank-alone')).toContainText(s.driver.name);
  await expect(admin.getByTestId('rank-with_passengers')).not.toContainText(s.driver.name);
});

test('driver sees this month\'s ranking with a group on the home screen', async () => {
  const card = driver.getByTestId('group-rank');
  // The administration may hide the driver's own place, the top list, or both (then there is no card).
  if (!s.view.rank && !s.view.rankList) { await expect(card).toHaveCount(0); return; }
  await expect(card).toContainText('ترتيب الوصول مع وفد');
  // Arrived alone only: no place yet in this ranking.
  if (s.view.rank) await expect(card).toContainText('لم تصل مع وفد هذا الشهر بعد');
  else await expect(card).not.toContainText('لم تصل مع وفد');
});

test('admin: the driver record shows the visit and the meal', async () => {
  const [d] = await call<any[]>(s.token, 'GET', `/v1/admin/drivers?q=${encodeURIComponent(s.driver.name)}`);
  expect(d).toBeTruthy();
  const food = await call<any>(s.token, 'GET', `/v1/admin/drivers/${d.id}/food`);
  expect(JSON.stringify(food)).toContain('redeem');
});

test('gate cashier reports cash received; the admin approves it; the cashier holds it', async () => {
  await gate.goto(URLS.cashier + '/reports');
  const before = await gate.getByTestId('cash-balance').innerText();
  await gate.getByLabel('المبلغ (ج.م)').fill('250');
  await gate.getByLabel('ملاحظة (اختياري)').fill(`E2E ${s.seed.run}`);
  await btn(gate, 'إرسال للمراجعة').click();
  await confirmModal(gate, 'تأكيد');
  await expect(gate.getByTestId('my-reports')).toContainText('قيد المراجعة');

  await admin.goto(URLS.admin + '/staff-reports?status=pending&period=all');
  const row = admin.locator('tr', { hasText: s.gate.name });
  await expect(row).toContainText(`E2E ${s.seed.run}`); // the cashier's note (the amount is shown in Arabic digits)
  await row.getByRole('button', { name: 'اعتماد' }).click();
  await confirmModal(admin, 'تأكيد');
  await expect(row).toHaveCount(0);
  // The decision reaches the cashier live.
  await expect(gate.getByTestId('my-reports').locator('li').first()).toContainText('مقبول', { timeout: 15_000 });
  await expect(gate.getByTestId('cash-balance')).not.toHaveText(before);
});

test('the shift analysis shows the gate cashier\'s shift: the cash received is what they should hold', async () => {
  await admin.goto(URLS.admin + '/shift-analysis?station=gate');
  await admin.getByLabel('الكاشير').selectOption({ label: s.gate.name });
  await expect(admin.getByRole('heading', { name: `وردية ${s.gate.name}` })).toBeVisible();
  await expect(admin.getByText('المفروض معه', { exact: false }).first()).toBeVisible();
  await expect(admin.getByRole('cell', { name: 'استلام من الإدارة' }).first()).toBeVisible();
  // By period: the same page for any days.
  await admin.getByRole('button', { name: 'حسب المدة' }).click();
  await expect(admin.getByRole('heading', { name: `${s.gate.name} في المدة` })).toBeVisible();
});

test('food cashier reports materials received; the admin rejects with a reason; the cashier sees why', async () => {
  await kitchen.goto(URLS.cashier + '/reports');
  // Three kinds: receiving the shift, handing it over, and materials from the administration.
  await expect(kitchen.getByRole('button', { name: 'استلام الوردية' })).toBeVisible();
  await expect(kitchen.getByRole('button', { name: 'تسليم الوردية' })).toBeVisible();
  await kitchen.getByRole('button', { name: 'خامات من الإدارة' }).click();
  await kitchen.getByLabel(new RegExp(s.material.name)).fill('5');
  await btn(kitchen, 'إرسال للمراجعة').click();
  const sent = kitchen.waitForResponse((r) => r.url().includes('/v1/scanner/reports') && r.request().method() === 'POST');
  await confirmModal(kitchen, 'تأكيد');
  expect((await sent).ok()).toBe(true); // saved before the admin opens the list
  await admin.goto(URLS.admin + '/staff-reports?status=pending&period=all');
  const row = admin.locator('tr', { hasText: s.kitchen.name });
  await expect(row).toContainText(s.material.name);
  await row.getByRole('button', { name: 'رفض' }).click();
  await admin.getByLabel(/سبب الرفض/).fill('العدد غير مطابق');
  await confirmModal(admin, 'حفظ');
  await expect(kitchen.getByTestId('my-reports')).toContainText('العدد غير مطابق', { timeout: 15_000 });
});

test('admin writes the recipe of a menu item from the counter\'s materials; the stock page shows the expected use', async () => {
  const row = () => admin.getByRole('row').filter({ has: admin.getByTestId(`recipe-${s.food.itemName}`) });
  const save = async (qty: string) => {
    await admin.goto(URLS.admin + '/catalog');
    await admin.getByTestId(`recipe-${s.food.itemName}`).click();
    const card = admin.getByTestId('recipe');
    await card.getByLabel(`كمية ${s.material.name}`).fill(qty);
    const put = admin.waitForResponse((r) => r.url().includes('/recipe') && r.request().method() === 'PUT');
    await card.getByRole('button', { name: 'حفظ الوصفة' }).click();
    expect((await put).ok()).toBe(true);
    await expect(card).toHaveCount(0);
  };
  await save('1');
  try {
    await expect(row()).toContainText('1 خامة');
    await admin.goto(URLS.admin + '/staff-reports?tab=stock');
    await expect(admin.getByRole('columnheader', { name: 'المتوقع حسب الوصفات' })).toBeVisible();
  } finally {
    await save(''); // leave the test item without a recipe
  }
  await expect(row()).toContainText('بلا وصفة');
});

test('admin moves the tip worker to the drinks counter; the cashier app switches by itself, without signing in again', async () => {
  const move = async (to: string, label: string) => {
    await admin.goto(URLS.admin + '/staff');
    const select = admin.getByLabel(`عمل ${s.gate.name}`);
    await select.selectOption(to);
    await confirmModal(admin, 'تأكيد');
    await expect(admin.getByRole('row').filter({ has: select })).toContainText(label);
    await expect(gate.locator('header')).toContainText(label, { timeout: 20_000 });
  };
  await gate.goto(URLS.cashier + '/');
  await expect(gate.locator('header')).toContainText('موظف الإكرامية');
  try {
    await move('drinks', 'كاشير المشروبات');
    await expect(gate.getByRole('link', { name: 'الوجبات' })).toBeVisible();
    await expect(gate.getByRole('link', { name: 'السحوبات' })).toHaveCount(0);
  } finally {
    await move('gate', 'موظف الإكرامية');
  }
  await expect(gate.getByRole('link', { name: 'السحوبات' })).toBeVisible();
});

test('gate reads a code from a hardware reader that types like a keyboard; slow typing is not a scan', async () => {
  await gate.goto(URLS.cashier + '/');
  await expect(gate.locator('.camera')).toBeVisible();
  await gate.keyboard.type('notAcode1234.abcd', { delay: 150 }); // a person typing
  await gate.keyboard.press('Enter');
  await expect(gate.locator('.alert.error')).toHaveCount(0);
  // A reader: a burst of keys ended by Enter, sent inside the page as fast as a real reader types.
  // No timers between keys: the page may be in the background, where the browser slows timers down.
  await gate.evaluate((text) => {
    for (const ch of [...text, 'Enter']) {
      const code = ch === 'Enter' ? 'Enter' : ch === '.' ? 'Period' : /[0-9]/.test(ch) ? `Digit${ch}` : `Key${ch.toUpperCase()}`;
      window.dispatchEvent(new KeyboardEvent('keydown', { key: ch, code, shiftKey: ch !== ch.toLowerCase(), bubbles: true }));
    }
  }, 'notAcode1234.abcd');
  await expect(gate.getByText('القارئ الخارجي متصل ويعمل.')).toBeVisible();
  // The camera can be turned off for a reader-only device, and on again.
  await gate.getByRole('button', { name: /إيقاف الكاميرا/ }).click();
  await expect(gate.getByTestId('reader-ready')).toBeVisible();
  await gate.getByRole('button', { name: 'تشغيل الكاميرا' }).click();
  await expect(gate.locator('.camera')).toBeVisible();
});

test('gate keeps working without internet: the device says it is ready, the app opens offline, the driver card comes from the device', async () => {
  await driver.goto(URLS.driver + '/');
  await gate.goto(URLS.cashier + '/queue');
  const ready = gate.getByTestId('offline-ready');
  for (const row of ['app', 'data', 'window']) await expect(ready.getByTestId(`ready-${row}`)).toHaveAttribute('data-ok', 'true', { timeout: 20_000 });
  await expect(ready.locator('.badge')).toHaveText('جاهز');
  const qr = await driverQr(driver);
  await gate.context().setOffline(true);
  try {
    await gate.reload(); // the app files come from the device
    await expect(gate.getByText(/بدون إنترنت · العمل مستمر/)).toBeVisible();
    await gate.getByRole('link', { name: 'مسح' }).click();
    await showToCamera(gate, qr);
    await expect(gate.getByText('النقاط (آخر معروف)')).toBeVisible(); // checked on the device with the saved keys
    await showToCamera(gate, null);
  } finally {
    await gate.context().setOffline(false);
  }
  await expect(gate.getByText(/بدون إنترنت · العمل مستمر/)).toHaveCount(0);
});

test('gate asks the administration to add money by hand; the admin approves it', async () => {
  const G_REASON = `إضافة E2E ${s.seed.run}`;
  await admin.goto(URLS.admin + '/limits');
  const reasons = admin.getByTestId('reasons-grant');
  await reasons.getByRole('textbox').fill(G_REASON);
  await reasons.getByRole('button', { name: 'إضافة' }).click();
  await expect(reasons).toContainText(G_REASON);
  try {
    await driver.goto(URLS.driver + '/');
    await gate.goto(URLS.cashier + '/');
    await showToCamera(gate, await freshQr());
    await btn(gate, 'إضافة رصيد يدوياً (بموافقة الإدارة)').click();
    await showToCamera(gate, null);
    await gate.getByLabel('المبلغ (ج.م)').fill('200');
    await gate.getByLabel('السبب').selectOption(G_REASON);
    await btn(gate, /^إرسال/).click();
    await expect(gate.getByText(/ستُضاف بعد موافقة الإدارة/)).toBeVisible();

    await admin.goto(URLS.admin + '/grant-requests');
    const row = admin.locator('tr', { hasText: G_REASON });
    await expect(row).toContainText(s.driver.name);
    await approveGrant(row);
  } finally {
    await admin.goto(URLS.admin + '/limits');
    await admin.getByTestId('reasons-grant').locator('li', { hasText: G_REASON }).getByRole('button', { name: 'إيقاف' }).click();
  }
});

test('gate takes money off a balance within the daily limit at once; the driver is told why', async () => {
  const D_REASON = `خصم E2E ${s.seed.run}`;
  await admin.goto(URLS.admin + '/limits');
  const reasons = admin.getByTestId('reasons-deduct');
  await reasons.getByRole('textbox').fill(D_REASON);
  await reasons.getByRole('button', { name: 'إضافة' }).click();
  await expect(reasons).toContainText(D_REASON);
  try {
    await gate.goto(URLS.cashier + '/');
    await showToCamera(gate, await freshQr());
    await btn(gate, 'خصم من الرصيد').click();
    await showToCamera(gate, null);
    await gate.getByLabel('المبلغ (ج.م)').fill('5');
    await gate.getByLabel('سبب الخصم (مطلوب)').selectOption(D_REASON);
    await btn(gate, /^خصم \(/).click();
    await expect(gate.getByTestId('deduct-confirm')).toContainText('يُخصم مباشرة');
    await confirmModal(gate, 'خصم الآن');
    await expect(gate.getByText(`تم خصم ${money(5)}`, { exact: false })).toBeVisible();
    await driver.goto(URLS.driver + '/notifications');
    // With the cash balance hidden from the app, the notice says only that something was taken off.
    await expect(driver.getByText(s.view.cash ? D_REASON : 'تم خصم جزء من رصيدك').first()).toBeVisible();
  } finally {
    await driver.goto(URLS.driver + '/'); // the next steps read the QR from the home screen
    await admin.goto(URLS.admin + '/limits');
    await admin.getByTestId('reasons-deduct').locator('li', { hasText: D_REASON }).getByRole('button', { name: 'إيقاف' }).click();
  }
});

test('gate pays money out at the counter from the driver\'s balance; the driver is told', async () => {
  await gate.goto(URLS.cashier + '/cash-out');
  await showToCamera(gate, await freshQr());
  await expect(gate.getByText('الرصيد المتاح للسحب')).toBeVisible();
  await showToCamera(gate, null);
  await gate.getByLabel('المبلغ المسحوب (ج.م)').fill('60');
  await btn(gate, /تأكيد السحب/).click();
  await confirmModal(gate, 'تأكيد');
  await expect(gate.getByText(`تم سحب ${money(60)}`, { exact: false })).toBeVisible();
  await driver.goto(URLS.driver + '/notifications');
  await expect(driver.getByText(/تم سحب 60/).first()).toBeVisible();
});

test('gate adds the reward and hands its cash over in one step: the alert shows the balance; the driver keeps it as it was', async () => {
  if (s.seed.role !== 'owner') {
    test.skip(true, 'a second reward the same day needs the cooldown off, which only the owner changes');
    return;
  }
  const { settings } = await call<{ settings: { cooldownMinutes: number } }>(s.token, 'GET', '/v1/admin/settings');
  const nat = await call<{ id: string }>(s.token, 'POST', '/v1/admin/nationalities', { name_ar: `جنسية E2E ${s.seed.run}` });
  await call(s.token, 'POST', '/v1/admin/vehicle-rates', { vehicle_class_id: s.vehicle.id, nationality_id: nat.id, cash_minor: 2_500 });
  await call(s.token, 'PATCH', '/v1/admin/settings', { settings: { cooldownMinutes: 0 } });
  try {
    await driver.goto(URLS.driver + '/');
    await gate.goto(URLS.cashier + '/');
    await showToCamera(gate, await freshQr());
    await btn(gate, 'نعم، معه ركاب').click();
    await showToCamera(gate, null);
    const balance = (await gate.locator('.hero .k', { hasText: 'النقدي' }).locator('xpath=following-sibling::div').innerText()).trim();
    await btn(gate, new RegExp(s.vehicle.name)).click();
    await btn(gate, new RegExp(`جنسية E2E ${s.seed.run}`)).click();
    await btn(gate, /إضافة رصيد وسحبه نقداً/).click();
    // The alert: add and withdraw, with the driver's balance before and after (unchanged).
    const alert = gate.locator('.modal').last();
    await expect(alert).toContainText(`إضافة رصيد ${money(25)} وسحبه نقداً`);
    await expect(alert.getByTestId('cash-out-confirm')).toContainText(`رصيده الآن ${balance}`);
    await expect(alert.getByTestId('cash-out-confirm')).toContainText(`فيبقى رصيده ${balance}`);
    const saved = gate.waitForResponse((r) => r.url().endsWith('/v1/scanner/rewards') && r.request().method() === 'POST');
    await confirmModal(gate, 'تأكيد');
    expect((await saved).status()).toBe(201);
    await expect(gate.getByText(`تمت إضافة رصيد ${money(25)} وسحبه نقداً`, { exact: false })).toBeVisible();
    await expect(gate.getByText(`رصيده الآن ${balance}`, { exact: false })).toBeVisible();
    await driver.goto(URLS.driver + '/notifications');
    await expect(driver.getByText(/تم سحب 25/).first()).toBeVisible();
  } finally {
    await call(s.token, 'PATCH', '/v1/admin/settings', { settings: { cooldownMinutes: settings.cooldownMinutes } });
    await call(s.token, 'PATCH', `/v1/admin/nationalities/${nat.id}`, { active: false });
  }
});

test('gate sells without internet only when the administration allows it; the sale uploads by itself when the connection is back', async () => {
  if (s.seed.role !== 'owner') {
    test.skip(true, 'changing offline sales needs the owner; the test admin is not the owner on this server');
    return;
  }
  const before = (await call<{ settings: { offline: { cashPurchasesEnabled: boolean; purchaseCapCashMinorPerDriver: number } } }>(s.token, 'GET', '/v1/admin/settings')).settings.offline;
  const offline = (o: Partial<typeof before>) => call(s.token, 'PATCH', '/v1/admin/settings', { settings: { offline: o } });
  await offline({ cashPurchasesEnabled: false });
  try {
    await offlineSale(false);
    await offline({ cashPurchasesEnabled: true, purchaseCapCashMinorPerDriver: Math.max(before.purchaseCapCashMinorPerDriver, 1000) });
    await offlineSale(true);
  } finally {
    await offline({ cashPurchasesEnabled: before.cashPurchasesEnabled, purchaseCapCashMinorPerDriver: before.purchaseCapCashMinorPerDriver });
  }
  await expect(gate.getByText(/عملية محفوظة|جارٍ رفع/)).toHaveCount(0, { timeout: 45_000 });
  await expect.poll(async () => (await call<any[]>(s.token, 'GET', '/v1/admin/orders'))
    .some((o) => o.driver_name === s.driver.name && o.status === 'paid' && String(o.items).includes(s.food.itemName)), { timeout: 15_000 }).toBe(true);
});

/** One cash sale with the connection cut. `allowed`: the administration lets cash be spent offline. */
async function offlineSale(allowed: boolean) {
  await driver.goto(URLS.driver + '/');
  // The device takes the new balance before the connection drops.
  await gate.goto(URLS.cashier + '/queue');
  const boot = gate.waitForResponse((r) => r.url().includes('/v1/sync/bootstrap') && r.ok());
  await btn(gate, /مزامنة الآن/).click();
  await boot;
  const qr = await freshQr();
  await gate.context().setOffline(true);
  try {
    await gate.getByRole('link', { name: 'مسح' }).click();
    await showToCamera(gate, qr);
    await btn(gate, 'بيع من الاستراحة').click();
    await showToCamera(gate, null);
    const balance = gate.getByText(/^الرصيد \(آخر معروف\):/);
    await expect(balance).toBeVisible(); // the sale screen is ready: settings read from the device
    const cash = gate.getByRole('button', { name: 'نقدي' }); // absent when buying with points is switched off: cash only
    if (await cash.isVisible()) await cash.click();
    await expect(balance).toContainText(money(135)); // 200 added − 5 taken off − 60 paid out, from the device
    await gate.locator('.item-row', { hasText: s.food.itemName }).getByRole('button', { name: 'زيادة' }).click();
    await btn(gate, 'تحصيل').click();
    if (allowed) {
      await expect(gate.getByText(/تم البيع بدون إنترنت/)).toBeVisible();
      await expect(gate.getByText(/بدون إنترنت · العمل مستمر · 1 عملية محفوظة/)).toBeVisible();
    } else {
      await expect(gate.locator('.alert.error')).toContainText('البيع بالرصيد النقدي بدون إنترنت متوقف من الإدارة');
      await btn(gate, 'رجوع', true).click(); // back from the sale also closes the driver's card
      await expect(gate.locator('.camera')).toBeVisible();
    }
  } finally {
    await gate.context().setOffline(false);
  }
}

/** The driver asks for money to a wallet, confirming with the code sent to the phone. Returns the request's row. */
async function askWithdrawal(pounds: number, wallet: string) {
  await driver.goto(URLS.driver + '/withdraw');
  await driver.getByLabel('المبلغ (ج.م)').fill(String(pounds));
  await btn(driver, 'محفظة إلكترونية').click();
  await driver.getByLabel('رقم الحساب أو المحفظة').fill(wallet);
  await btn(driver, /إرسال رمز التأكيد/).click();
  const code = await driver.getByText('وضع تجريبي').locator('b').innerText();
  await driver.getByLabel('رمز التأكيد المرسل إلى هاتفك').fill(code);
  await btn(driver, /تأكيد طلب سحب/).click();
  const row = driver.locator('.list li').filter({ hasText: wallet.slice(-4) }).first();
  await expect(row).toContainText('محفظة إلكترونية');
  await gate.goto(URLS.cashier + '/withdrawals');
  await gate.locator('li', { hasText: s.driver.name }).filter({ hasText: money(pounds) }).first().getByRole('button', { name: /فتح/ }).click();
  return row;
}

test('driver asks to withdraw to a new wallet: it waits for the safety period, so the gate rejects it and the money returns', async () => {
  const row = await askWithdrawal(50, '01000000000');
  await expect(gate.getByText('وجهة جديدة لم يُدفع إليها من قبل')).toBeVisible();
  await gate.getByLabel('سبب الرفض').fill('رقم المحفظة غير صحيح');
  await btn(gate, 'رفض وإرجاع المبلغ').click();
  // Reload the driver only once the rejection is saved: a reload before it shows the request still waiting.
  const saved = gate.waitForResponse((r) => /\/v1\/scanner\/withdrawals\/[^/]+\/reject$/.test(r.url()));
  await confirmModal(gate, 'تأكيد');
  expect((await saved).ok()).toBe(true);
  await driver.reload();
  await expect(row).toContainText('رقم المحفظة غير صحيح');
  await expect(row).toContainText('مرفوض');
});

test('with no safety period set, the gate approves the driver\'s withdrawal and pays it; the driver sees it paid', async () => {
  if (s.seed.role !== 'owner') {
    test.skip(true, 'changing the safety period needs the owner; the test admin is not the owner on this server');
    return;
  }
  const hours = (await call<{ settings: { newDestinationCooldownHours: number } }>(s.token, 'GET', '/v1/admin/settings')).settings.newDestinationCooldownHours;
  await call(s.token, 'PATCH', '/v1/admin/settings', { settings: { newDestinationCooldownHours: 0 } });
  try {
    const row = await askWithdrawal(50, '01000000001');
    await btn(gate, 'موافقة', true).click();
    await btn(gate, 'تم التحويل').click();
    await confirmModal(gate, 'تأكيد');
    await expect(gate.getByText('تم تسجيل الدفع باسمك')).toBeVisible();
    await driver.reload();
    await expect(row).toContainText('مدفوع');
  } finally {
    await call(s.token, 'PATCH', '/v1/admin/settings', { settings: { newDestinationCooldownHours: hours } });
  }
});

test('admin makes a printed card; the driver links it; the gate serves the driver by the card; the driver cancels it', async () => {
  await admin.goto(URLS.admin + '/cards');
  await admin.getByLabel('العدد (حتى 100)').fill('1');
  const made = admin.waitForResponse((r) => /\/v1\/admin\/cards$/.test(r.url()) && r.request().method() === 'POST');
  await btn(admin, 'إنشاء وطباعة').click();
  const [card] = await (await made).json() as { id: string }[];
  await expect.poll(() => admin.evaluate(() => (window as any).__prints)).toBeGreaterThan(0);
  const [printed] = await call<{ code: string }[]>(s.token, 'POST', '/v1/admin/cards/print', { ids: [card!.id] });

  await driver.goto(URLS.driver + '/');
  await btn(driver, 'ربط كارت').click();
  await showToCamera(driver, await qrImage(printed!.code)); // the driver scans the card with the phone camera
  await confirmModal(driver, 'ربط'); // "whoever holds it can use your balance"
  await showToCamera(driver, null);
  await expect(driver.getByText('مربوط بحسابك')).toBeVisible();

  await gate.goto(URLS.cashier + '/');
  await showToCamera(gate, await qrImage(printed!.code));
  await expect(gate.getByText(/كارت مطبوع رقم/)).toBeVisible();
  await expect(gate.getByText(s.driver.name).first()).toBeVisible();
  await showToCamera(gate, null);
  await btn(gate, 'إنهاء').click();

  await driver.getByRole('button', { name: 'إلغاء' }).click();
  await confirmModal(driver, 'تأكيد');
  await expect(btn(driver, 'ربط كارت')).toBeVisible();
});

test('admin turns InstaPay off; the driver\'s withdrawal form stops offering it; turned on again', async () => {
  if (s.seed.role !== 'owner') {
    // Staging signs in as a manager, never the owner: the switches are the owner's alone, so they must be shown locked.
    await admin.goto(URLS.admin + '/settings');
    await expect(admin.getByTestId('payout-methods').getByRole('switch', { name: 'إنستاباي' })).toBeDisabled();
    return;
  }
  const flip = async (label: string) => {
    await admin.goto(URLS.admin + '/settings');
    const row = admin.getByTestId('payout-methods').locator('label', { hasText: 'إنستاباي' });
    const saved = admin.waitForResponse((r) => r.url().includes('/v1/admin/settings') && r.request().method() === 'PATCH');
    await row.click();
    expect((await saved).ok()).toBe(true); // the label changes at once; wait for the save itself
    await expect(row).toContainText(label);
  };
  await flip('متوقفة');
  try {
    await driver.goto(URLS.driver + '/withdraw');
    await expect(driver.getByRole('button', { name: 'محفظة إلكترونية' })).toBeVisible();
    await expect(driver.getByRole('button', { name: 'إنستاباي' })).toHaveCount(0);
  } finally {
    await flip('مفعّلة');
  }
  await driver.reload();
  await expect(driver.getByRole('button', { name: 'إنستاباي' })).toBeVisible();
});

test('admin hides the points from the driver app; the open app drops them at once; shown again', async () => {
  const sw = (name: string) => admin.getByTestId('driver-view').getByRole('switch', { name });
  if (s.seed.role !== 'owner') {
    await admin.goto(URLS.admin + '/settings');
    await expect(sw('النقاط')).toBeDisabled();
    return;
  }
  if (!s.view.points) return; // already hidden on this server: the flip below starts from «shown»
  await driver.goto(URLS.driver + '/');
  const balances = driver.getByTestId('balances');
  await expect(balances).toContainText('النقاط');
  const flip = async (label: string) => {
    await admin.goto(URLS.admin + '/settings');
    const row = admin.getByTestId('driver-view').locator('label', { hasText: 'النقاط' });
    const saved = admin.waitForResponse((r) => r.url().includes('/v1/admin/settings') && r.request().method() === 'PATCH');
    await row.click();
    expect((await saved).ok()).toBe(true);
    await expect(row).toContainText(label);
  };
  await flip('مخفي');
  try {
    // No reload: the open app is told over the socket.
    await expect(balances).not.toContainText('النقاط');
    await expect(balances).toContainText('الرصيد النقدي');
  } finally {
    await flip('يظهر');
  }
  await expect(balances).toContainText('النقاط');
});

test('owner gives a one-time bonus to the test driver by name; the driver is told at once', async () => {
  await admin.goto(URLS.admin + '/bonuses');
  if (s.seed.role !== 'owner') {
    await expect(admin.getByText('إضافة المكافآت وإيقافها للمالك فقط')).toBeVisible();
    return;
  }
  const TITLE = `مكافأة E2E ${s.seed.run}`;
  const form = admin.getByTestId('bonus-form');
  await form.getByLabel('عنوان المكافأة (يظهر للسائق)').fill(TITLE);
  await form.getByRole('button', { name: 'نقاط' }).click();
  await form.getByLabel('النقاط لكل شخص').fill('3');
  await form.getByLabel('لمن').selectOption('list');
  await form.getByLabel('بحث بالاسم أو الهاتف أو اللوحة').fill(s.driver.name);
  await form.getByRole('button', { name: 'بحث' }).click();
  await form.locator('li', { hasText: s.driver.name }).getByRole('button', { name: 'إضافة' }).click();
  await expect(form.getByTestId('bonus-people')).toContainText(s.driver.name);
  await form.getByRole('button', { name: 'معاينة من يستحقها' }).click();
  await expect(form.getByText(/لو صُرفت الآن: ١ شخص/)).toBeVisible();
  await form.getByRole('button', { name: 'حفظ المكافأة' }).click();
  await expect(admin.getByTestId('bonus-confirm')).toContainText('تُصرف الآن');
  await confirmModal(admin, 'حفظ وصرف الآن');
  const row = admin.getByTestId('bonus-list').locator('tr', { hasText: TITLE });
  await expect(row).toContainText('تم الصرف');
  await driver.goto(URLS.driver + '/notifications');
  await expect(driver.getByText(`مكافأة: ${TITLE}`).first()).toBeVisible();
  await driver.goto(URLS.driver + '/');
});

test('owner gives a food bonus with no end date; it shows in the driver\'s meal card', async () => {
  if (s.seed.role !== 'owner') return; // the form is the owner's only (checked above)
  const TITLE = `وجبة E2E ${s.seed.run}`;
  await admin.goto(URLS.admin + '/bonuses');
  const form = admin.getByTestId('bonus-form');
  await form.getByLabel('عنوان المكافأة (يظهر للسائق)').fill(TITLE);
  await form.getByRole('button', { name: 'طعام وشراب' }).click();
  await form.getByLabel('الصنف').selectOption({ label: s.food.kindName });
  await form.getByLabel('العدد لكل شخص').fill('1');
  await form.getByLabel('لمن').selectOption('list');
  await form.getByLabel('بحث بالاسم أو الهاتف أو اللوحة').fill(s.driver.name);
  await form.getByRole('button', { name: 'بحث' }).click();
  await form.locator('li', { hasText: s.driver.name }).getByRole('button', { name: 'إضافة' }).click();
  await form.getByRole('button', { name: 'حفظ المكافأة' }).click();
  await expect(admin.getByTestId('bonus-confirm')).toContainText(`${s.food.kindName} × ١`);
  await expect(admin.getByTestId('bonus-confirm')).toContainText('بدون تاريخ انتهاء');
  await confirmModal(admin, 'حفظ وصرف الآن');
  await expect(admin.getByTestId('bonus-list').locator('tr', { hasText: TITLE })).toContainText('تم الصرف');
  await expect(admin.getByTestId('bonus-list').locator('tr', { hasText: TITLE })).toContainText('بدون تاريخ انتهاء');
  await driver.goto(URLS.driver + '/');
  await expectMeal(driver.locator('.card', { hasText: 'وجبتك' }), s.food.kindName);
});

test('owner adds a branch; the staff page shows each person\'s branch', async () => {
  if (s.seed.role !== 'owner') return; // branches are the owner's
  const NAME = `فرع E2E ${s.seed.run}`;
  await admin.goto(URLS.admin + '/branches');
  const form = admin.getByTestId('branch-form');
  await form.getByLabel('اسم الفرع').fill(NAME);
  await form.getByLabel('العنوان (اختياري)').fill('طريق تجريبي');
  await form.getByRole('button', { name: 'إضافة الفرع' }).click();
  const row = admin.getByTestId('branch-list').locator('tr', { hasText: NAME });
  await expect(row).toContainText('يعمل');
  await expect(admin.getByTestId('branch-list').locator('tr', { hasText: 'الفرع الرئيسي' })).toContainText('فيه كل ما سُجّل قبل الفروع');
  await admin.goto(URLS.admin + '/staff');
  await expect(admin.locator('tr', { hasText: s.kitchen.name }).first()).toContainText('الفرع الرئيسي');
  // Stopping it asks first; it stays listed as stopped.
  await admin.goto(URLS.admin + '/branches');
  await row.getByRole('button', { name: 'إيقاف' }).click();
  await confirmModal(admin, 'تأكيد');
  await expect(row).toContainText('موقوف');
});

const ADMIN_PAGES = ['', 'bonuses', 'drivers', 'cards', 'device-approvals', 'withdrawals', 'grant-requests', 'food-requests', 'flagged', 'alerts',
  'branches', 'activity', 'analytics', 'consumption', 'consumption?station=drinks', 'audit', 'catalog', 'vehicle-classes', 'staff', 'settings', 'staff-reports', 'staff-reports?tab=cash',
  'staff-reports?tab=stock', 'staff-reports?tab=materials', 'limits', 'identify-requests', 'notify', 'shift-analysis', 'shift-analysis?mode=period',
  'shift-analysis?station=gate'];

test('driver signs in on a new phone: code, then the admin\'s approval; the old phone\'s QR stops working', async ({ browser }) => {
  await driver.goto(URLS.driver + '/');
  const oldQr = await freshQr();
  const phone2 = await openApp(browser, 'driver-new-phone', URLS.driver, PHONE);
  await phone2.getByLabel('رقم الهاتف').fill(s.driver.phone);
  await btn(phone2, 'متابعة').click();
  await phone2.getByLabel('رمز التحقق').fill(await phone2.locator('.ltr').filter({ hasText: /^\d{6}$/ }).first().innerText());
  await btn(phone2, 'دخول').click();
  await btn(phone2, 'إرسال رمز التحقق').click();
  await phone2.getByLabel('رمز التحقق').fill(await phone2.getByText('وضع تجريبي').locator('b').innerText());
  await btn(phone2, 'تسجيل الهاتف').click();
  await expect(phone2.getByText('هاتفك الجديد بانتظار الموافقة')).toBeVisible();

  await admin.goto(URLS.admin + '/device-approvals');
  const row = admin.locator('tr', { hasText: s.driver.name });
  await row.getByRole('button', { name: 'موافقة' }).click();
  await expect(row).toHaveCount(0);
  const qr = phone2.locator('.qr-frame canvas');
  if (!(await qr.waitFor({ timeout: 10_000 }).then(() => true, () => false))) await btn(phone2, 'تحديث الحالة').click();
  await expect(qr).toBeVisible();
  await touch(phone2);

  await gate.goto(URLS.cashier + '/');
  await showToCamera(gate, oldQr);
  await expect(gate.locator('.alert.error')).toBeVisible();
  await showToCamera(gate, null);
  await driver.context().close();
  driver = phone2; // the rest of the journey uses the new phone
});

test('admin registers a place worker with a daily allowance; the gate gives nothing; the food counter hands out the day\'s share', async ({ browser }) => {
  const name = `عامل اختبار آلي ${s.seed.run}`;
  const phone = testPhone(s.seed.test_phone_prefix);
  const allowance = admin.getByLabel(`${s.food.kindName} لـ عامل في المكان`);
  const setAllowance = async (n: string) => {
    await admin.goto(URLS.admin + '/vehicle-classes');
    await allowance.fill(n);
    const saved = admin.waitForResponse((r) => /\/v1\/admin\/vehicle-classes\/[^/]+\/food$/.test(r.url()));
    await admin.locator('tr', { has: allowance }).getByRole('button', { name: 'حفظ' }).click();
    expect((await saved).ok()).toBe(true);
  };
  try {
    // The worker row has no points, only the daily allowance.
    await setAllowance('2');

    await admin.goto(URLS.admin + '/drivers');
    await btn(admin, 'تسجيل جديد').click();
    await admin.getByLabel('التسجيل كـ').selectOption({ label: 'عامل في المكان' });
    await expect(admin.getByText('يستلم حصته اليومية من الطعام والمشروبات')).toBeVisible();
    await admin.getByLabel('رقم الهاتف').fill(phone);
    await admin.getByLabel('الاسم بالكامل').fill(name);
    await admin.locator('.modal input[type="file"]').setInputFiles({ name: 'id.png', mimeType: 'image/png', buffer: LICENSE_PNG });
    await expect(admin.getByRole('img', { name: 'صورة البطاقة' })).toBeVisible();
    await btn(admin, 'حفظ').click();
    await expect(admin.getByText(name).first()).toBeVisible();
    await expect(admin.getByRole('heading', { name: /منح نقاط/ })).toHaveCount(0); // no points for a worker

    // The worker signs in on their phone: the first phone is activated at once.
    const worker = await openApp(browser, 'place-worker', URLS.driver, PHONE);
    await worker.getByLabel('رقم الهاتف').fill(phone);
    await btn(worker, 'متابعة').click();
    await worker.getByLabel('رمز التحقق').fill(await worker.locator('.ltr').filter({ hasText: /^\d{6}$/ }).first().innerText());
    await btn(worker, 'دخول').click();
    await btn(worker, 'تفعيل الهاتف').click();
    await expect(worker.locator('.qr-frame canvas')).toBeVisible();
    await expectMeal(worker.locator('.card', { hasText: 'حصتك اليوم' }), `${s.food.kindName} × ٢`);
    await expect(worker.getByText('النقاط', { exact: true })).toHaveCount(0);

    // The gate: no reward, no sale, only the note and «إنهاء».
    await gate.goto(URLS.cashier + '/');
    await showToCamera(gate, await driverQr(worker));
    await expect(gate.getByText('عامل في المكان: لا تُمنح له مكافآت')).toBeVisible();
    await showToCamera(gate, null);
    await expect(btn(gate, 'بيع من الاستراحة')).toHaveCount(0);
    await btn(gate, 'إنهاء').click();

    // The food counter hands out from the day's share (filled in already).
    await kitchen.goto(URLS.cashier + '/');
    await btn(worker, 'رمز جديد').click();
    await worker.waitForTimeout(500);
    await showToCamera(kitchen, await driverQr(worker));
    await expect(kitchen.getByText(name).first()).toBeVisible();
    await showToCamera(kitchen, null);
    await expect(kitchen.getByText(/حصة اليوم حتى/)).toBeVisible();
    await btn(kitchen, 'صرف', true).click();
    await expect(btn(kitchen, 'العميل التالي')).toBeVisible();
    await btn(kitchen, 'العميل التالي').click();
    // The counter fills in one of each kind: one of the two is left, shown live on the worker's phone.
    await expectMeal(worker.locator('.card', { hasText: 'حصتك اليوم' }), `${s.food.kindName} × ١`);
    await worker.context().close();
  } finally {
    await setAllowance('0');
  }
});

test('admin: every screen on desktop and phone is clean and has no serious accessibility problem', async () => {
  test.setTimeout(240_000); // about 20 pages, twice, with an accessibility scan each
  const report: string[] = [];
  for (const vp of [DESKTOP, PHONE]) {
    await admin.setViewportSize(vp);
    for (const path of ADMIN_PAGES) {
      await admin.goto(`${URLS.admin}/${path}`);
      await admin.locator('.spinner').first().waitFor({ state: 'detached' }).catch(() => undefined);
      await admin.waitForTimeout(300);
      await expectCleanScreen(admin, `/${path} at ${vp.width}px`);
      if (vp === DESKTOP) {
        const axe = await new AxeBuilder({ page: admin }).withTags(['wcag2a', 'wcag2aa']).analyze();
        for (const v of axe.violations) report.push(`/${path}: [${v.impact}] ${v.id} (${v.nodes.length}) ${v.help}`);
      }
    }
  }
  test.info().annotations.push({ type: 'accessibility', description: report.join('\n') || 'no violations' });
  const blocking = report.filter((r) => /\[(critical|serious)\]/.test(r));
  expect(blocking, 'serious or critical accessibility problems').toEqual([]);
});

test('driver and cashier screens are clean on a phone', async () => {
  for (const [p, base, paths] of [[driver, URLS.driver, ['', 'history', 'withdraw', 'notifications']], [gate, URLS.cashier, ['', 'queue', 'activity', 'reports']], [kitchen, URLS.cashier, ['', 'activity', 'reports']]] as const) {
    for (const path of paths) {
      await p.goto(`${base}/${path}`);
      await p.waitForTimeout(700);
      await expectCleanScreen(p, `${base}/${path}`);
    }
    const axe = await new AxeBuilder({ page: p }).withTags(['wcag2a', 'wcag2aa']).analyze();
    expect(axe.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious').map((v) => `${v.id} (${v.nodes.length}): ${v.help} → ${v.nodes[0]?.target.join(' ')}`),
      `${base} serious or critical accessibility problems`).toEqual([]);
  }
});

test('no page error and no server error during the whole journey', () => {
  expect(problems).toEqual([]);
});
