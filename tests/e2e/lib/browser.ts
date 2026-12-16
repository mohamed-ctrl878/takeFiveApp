import { expect, type Browser, type Page } from '@playwright/test';
import QRCode from 'qrcode';
import { totp } from './api.js';

/**
 * Runs in every page before the app: a fake camera that shows whatever image the test puts in front of it
 * (window.__show), no real printing, and counters for sounds. The apps read QR codes from this camera exactly as
 * from a phone camera, so scanning is tested end to end.
 */
function fakeDevices() {
  const w = window as any;
  w.__prints = 0; w.print = () => { w.__prints++; };
  w.__beeps = 0;
  const AC = window.AudioContext;
  if (AC) {
    const make = AC.prototype.createOscillator;
    AC.prototype.createOscillator = function (this: AudioContext) {
      const o = make.call(this); const start = o.start.bind(o);
      o.start = (...a: any[]) => { w.__beeps++; return (start as any)(...a); };
      return o;
    };
  }
  navigator.vibrate = () => true;
  const c = document.createElement('canvas'); c.width = 640; c.height = 480;
  let img: HTMLImageElement | null = null, n = 0;
  const draw = () => {
    const g = c.getContext('2d')!; g.fillStyle = '#fff'; g.fillRect(0, 0, 640, 480);
    if (img) g.drawImage(img, 120, 40, 400, 400);
    g.fillStyle = (n++ % 2) ? '#eee' : '#ddd'; g.fillRect(0, 0, 4, 4);
  };
  setInterval(draw, 80);
  w.__show = (u: string | null) => new Promise<void>((r) => { if (!u) { img = null; return r(); } const i = new Image(); i.onload = () => { img = i; r(); }; i.src = u; });
  if (navigator.mediaDevices) navigator.mediaDevices.getUserMedia = async () => { draw(); return c.captureStream(15); };
}

export const PHONE = { width: 390, height: 844 };
export const DESKTOP = { width: 1280, height: 850 };

/** Problems seen by any page (uncaught errors, server errors); the journey fails at the end if there are any. */
export const problems: string[] = [];

export async function openApp(browser: Browser, name: string, url: string, viewport = PHONE): Promise<Page> {
  const ctx = await browser.newContext({ viewport, locale: 'ar-EG', timezoneId: 'Africa/Cairo' });
  await ctx.addInitScript(fakeDevices);
  const p = await ctx.newPage();
  p.on('pageerror', (e) => problems.push(`${name}: page error: ${e.message}`));
  p.on('response', (r) => { if (r.status() >= 500) problems.push(`${name}: HTTP ${r.status()} ${r.url()}`); });
  await p.goto(url);
  return p;
}

export const btn = (p: Page, name: string | RegExp, exact = false) => p.getByRole('button', { name, exact });
export const confirmModal = (p: Page, name: string | RegExp) => p.locator('.modal').last().getByRole('button', { name }).click();
/** A click on an empty spot: browsers only allow sound after the user touched the page. */
export const touch = (p: Page) => p.mouse.click(5, 300);

export async function showToCamera(p: Page, dataUrl: string | null) {
  await p.evaluate((u) => (window as any).__show(u), dataUrl);
}
export const qrImage = (text: string) => QRCode.toDataURL(text, { margin: 4, width: 400 });
/** The QR on the driver's phone, as the cashier's camera would see it. */
export async function driverQr(driver: Page): Promise<string> {
  return driver.locator('.qr-frame canvas').evaluate((c: HTMLCanvasElement) => {
    const o = document.createElement('canvas'); o.width = c.width + 60; o.height = c.height + 60;
    const g = o.getContext('2d')!; g.fillStyle = '#fff'; g.fillRect(0, 0, o.width, o.height); g.drawImage(c, 30, 30);
    return o.toDataURL();
  });
}

export async function adminSignIn(p: Page, email: string, password: string, secret: string) {
  await p.getByLabel('البريد الإلكتروني أو الهاتف').fill(email);
  await p.getByLabel('كلمة المرور').fill(password);
  await btn(p, 'دخول').click();
  const code = p.getByLabel('رمز تطبيق المصادقة');
  await code.waitFor();
  if (Date.now() % 30_000 > 27_000) await p.waitForTimeout(3_500);
  await code.fill(totp(secret));
  await btn(p, 'تأكيد الدخول').click();
  await expect(p.locator('.live-dot.on')).toBeVisible();
  await touch(p);
}

/** Pairs the cashier's device by showing its pairing QR to the camera, then signs the cashier in. */
export async function cashierSignIn(p: Page, c: { phone: string; password: string; pair: string }) {
  await showToCamera(p, await qrImage(c.pair));
  await p.getByLabel('رقم الهاتف').fill(c.phone);
  await showToCamera(p, null);
  await p.getByLabel('كلمة المرور').fill(c.password);
  await btn(p, 'دخول').click();
  await expect(p.locator('.live-dot.on')).toBeVisible();
  await touch(p);
}

/** Layout checks for any screen: nothing wider than the screen, no "undefined"/"NaN", no error box. */
export async function expectCleanScreen(p: Page, label: string) {
  const r = await p.evaluate(() => ({
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    junk: (document.body.innerText.match(/undefined|NaN|\[object|Invalid Date/) ?? [])[0] ?? null,
    error: (document.querySelector('.alert.error') as HTMLElement | null)?.innerText ?? null,
  }));
  expect(r.overflow, `${label}: wider than the screen`).toBeLessThanOrEqual(1);
  expect(r.junk, `${label}: broken text`).toBeNull();
  expect(r.error, `${label}: error shown`).toBeNull();
}
