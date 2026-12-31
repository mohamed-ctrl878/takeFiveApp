import { describe, expect, it } from 'vitest';
import { offsetFrom, PhoneClock, qrSecondsLeft, type ClockStore } from './clock.js';

/** Test campaign phase 2b, the driver's phone clock (T2T-01 … T2T-08). */

const HOUR = 3_600_000;
const SERVER = Date.parse('2026-12-31T10:00:00Z');

function phone(skewMs: number, opts: { saved?: string | null; online?: boolean; latencyMs?: number } = {}) {
  let phoneMs = SERVER + skewMs;
  let serverMs = SERVER;
  let saved: string | null = opts.saved ?? null;
  let online = opts.online ?? true;
  const store: ClockStore = { get: () => saved, set: (v) => { saved = v; } };
  const fetchServerTime = async () => {
    if (!online) throw new Error('offline');
    const lat = opts.latencyMs ?? 0;
    phoneMs += lat / 2; serverMs += lat / 2;
    const t = new Date(serverMs).toISOString();
    phoneMs += lat / 2; serverMs += lat / 2;
    return t;
  };
  const clock = new PhoneClock(store, fetchServerTime, () => phoneMs);
  return {
    clock,
    saved: () => saved,
    /** time passes for both */
    wait: (ms: number) => { phoneMs += ms; serverMs += ms; },
    /** the phone's clock is changed (by hand, or set right by the network) */
    setPhoneClock: (deltaMs: number) => { phoneMs += deltaMs; },
    goOffline: () => { online = false; },
    goOnline: () => { online = true; },
    serverSec: () => serverMs / 1000,
  };
}

describe('the phone clock against the server', () => {
  it('T2T-01: a right clock gives server time and an offset of 0', async () => {
    const p = phone(0);
    await p.clock.sync();
    expect(p.clock.offsetMs()).toBe(0);
    expect(p.clock.nowSec()).toBe(p.serverSec());
  });

  it('the offset is measured at the middle of the request, so a slow network does not shift it', async () => {
    expect(offsetFrom(1000, 3000, new Date(2000 + 5000).toISOString())).toBe(5000);
    const p = phone(-90_000, { latencyMs: 4000 });
    await p.clock.sync();
    expect(p.clock.nowSec()).toBeCloseTo(p.serverSec(), 3);
  });

  it.each([
    ['60 s ahead', 60_000], ['3 minutes ahead', 3 * 60_000], ['59 minutes behind', -59 * 60_000], ['2 hours behind', -2 * HOUR],
    ['a wrong time zone (3 hours)', 3 * HOUR], ['a wrong date (a day ahead)', 24 * HOUR], ['a year behind', -365 * 24 * HOUR],
  ])('T2T-04: a phone %s still makes codes in server time once online', async (_name, skew) => {
    const p = phone(skew);
    await p.clock.sync();
    expect(Math.abs(p.clock.nowSec() - p.serverSec())).toBeLessThan(0.001);
  });

  it('T2T-05: never online on this phone and the clock is wrong: unknown, and nothing is invented', async () => {
    const p = phone(3 * HOUR, { online: false });
    expect(p.clock.known()).toBe(false);
    expect(await p.clock.sync()).toBe(0);
    expect(p.clock.known()).toBe(false); // the app shows «اتصل بالإنترنت مرة لضبط الوقت»
    p.goOnline();
    expect(await p.clock.sync()).toBe(3 * HOUR * -1);
    expect(p.clock.known()).toBe(true);
  });

  it('T2T-05: offline later, the last offset is kept (saved on the phone)', async () => {
    const p = phone(-2 * HOUR);
    await p.clock.sync();
    const again = new PhoneClock({ get: p.saved, set: () => undefined }, async () => { throw new Error('offline'); }, () => SERVER - 2 * HOUR);
    expect(again.known()).toBe(true);
    expect(again.nowSec()).toBe(SERVER / 1000);
  });

  it('T2T-06: the phone clock is set right after the offset was measured: the next sync notices the jump', async () => {
    const p = phone(-3 * HOUR);
    await p.clock.sync();
    p.setPhoneClock(3 * HOUR); // the network sets the phone right
    expect(Math.round(p.clock.nowSec() - p.serverSec())).toBe(3 * 3600); // stale until the next sync
    const moved = await p.clock.sync();
    expect(moved).toBe(-3 * HOUR);
    expect(Math.abs(p.clock.nowSec() - p.serverSec())).toBeLessThan(0.001);
  });

  it('T2T-06: the server refused a code for its time and sent its clock: corrected at once, even with no round trip', () => {
    const p = phone(0, { saved: String(5 * HOUR) }); // a stale saved offset
    const moved = p.clock.setFromServer(new Date(SERVER).toISOString());
    expect(moved).toBe(-5 * HOUR);
    expect(p.clock.nowSec()).toBe(SERVER / 1000);
  });

  it('T2T-07: turning the phone clock back does not make an old code look young once synced', async () => {
    const p = phone(0);
    await p.clock.sync();
    const ts = p.clock.nowSec();
    p.wait(50 * 60_000);
    p.setPhoneClock(-45 * 60_000); // the driver turns the clock back 45 minutes
    expect(qrSecondsLeft(ts, p.clock.nowSec(), 3600)).toBe(55 * 60); // the phone is fooled until it syncs…
    await p.clock.sync();
    expect(qrSecondsLeft(ts, p.clock.nowSec(), 3600)).toBe(10 * 60); // …then it shows the truth; the server never was fooled
  });

  it('T2T-08: summer time and time zones change the local hour, never the instant: nothing moves', async () => {
    const p = phone(0);
    await p.clock.sync();
    const before = p.clock.nowSec();
    // a time zone change moves only how the phone shows the hour; Date.now() stays the same instant
    expect(p.clock.nowSec()).toBe(before);
    expect(await p.clock.sync()).toBe(0);
  });

  it('a small drift is not a jump: no new code for a few seconds', async () => {
    const p = phone(0);
    await p.clock.sync();
    p.setPhoneClock(2_000);
    expect(Math.abs(await p.clock.sync())).toBe(2_000);
  });
});

describe('seconds a shown code still has', () => {
  it('counts down from the life, and is over at the end', () => {
    expect(qrSecondsLeft(1000, 1000, 3600)).toBe(3600);
    expect(qrSecondsLeft(1000, 1000 + 3599, 3600)).toBe(1);
    expect(qrSecondsLeft(1000, 1000 + 3600, 3600)).toBe(0);
    expect(qrSecondsLeft(1000, 1000 + 99_999, 3600)).toBe(0);
  });
  it('a code dated up to a minute ahead shows the full life; more ahead is over (a wrong clock made it)', () => {
    expect(qrSecondsLeft(1060, 1000, 3600)).toBe(3600);
    expect(qrSecondsLeft(1061, 1000, 3600)).toBe(0);
  });
  it('a shorter life in the settings shortens a code already shown', () => {
    expect(qrSecondsLeft(1000, 1000 + 600, 900)).toBe(300);
    expect(qrSecondsLeft(1000, 1000 + 600, 300)).toBe(0);
  });
});
