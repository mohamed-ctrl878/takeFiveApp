import { describe, expect, it } from 'vitest';
import type { DomainError } from '@tf/domain';
import {
  b64urlEncode, CARD_PREFIX, createQr, generateDeviceKeyPair, isCardCode, MemoryReplayCache, parseQr, signBytes, verifyQr,
  type DriverDirectoryEntry,
} from './index.js';

/**
 * Many scanning cases for the shared QR check (the same code runs on the cashier's tablet offline and on the server).
 * Every case says what a cashier would see: OK or the error code.
 */
const MID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const enc = (o: unknown) => b64urlEncode(new TextEncoder().encode(JSON.stringify(o)));
async function code(p: Promise<unknown>) { try { await p; return 'OK'; } catch (e) { return (e as DomainError).code ?? String(e); } }

async function phone(opts: { status?: string; revoked?: boolean; kid?: string } = {}) {
  const { privateKey, publicJwk } = await generateDeviceKeyPair();
  const kid = opts.kid ?? 'k1';
  const dir: DriverDirectoryEntry = { memberId: MID, status: opts.status ?? 'approved', keys: [{ kid, publicJwk, revoked: !!opts.revoked }] };
  const lookups: string[] = [];
  const lookupDriver = (id: string) => { lookups.push(id); return id === MID ? dir : undefined; };
  const qr = (nowSec: number, extra: { mid?: string; kid?: string; nonce?: string } = {}) =>
    createQr(privateKey, { memberId: extra.mid ?? MID, kid: extra.kid ?? kid, nowSec, nonce: extra.nonce });
  /** Signs any payload, valid or not, as the phone would. */
  const signed = async (payload: unknown) => { const p = enc(payload); return `${p}.${await signBytes(privateKey, new TextEncoder().encode(p))}`; };
  return { privateKey, publicJwk, dir, lookupDriver, lookups, qr, signed };
}
const check = (qr: string, lookupDriver: (id: string) => DriverDirectoryEntry | undefined, nowSec: number, windowSec = 3600) =>
  code(verifyQr(qr, { nowSec, windowSec, lookupDriver }));

describe('scanning: the shape of the code', () => {
  const T = 1_800_000_000;
  const bad: [string, string][] = [
    ['empty text', ''],
    ['no dot', 'abcdef'],
    ['three parts', 'a.b.c'],
    ['empty payload', '.abc'],
    ['empty signature', 'abc.'],
    ['payload not base64', '%%%.abc'],
    ['payload not JSON', `${b64urlEncode(new TextEncoder().encode('hello'))}.abc`],
    ['JSON null', `${enc(null)}.abc`],
    ['JSON array', `${enc([1, 2])}.abc`],
    ['wrong version', `${enc({ v: 2, mid: MID, kid: 'k1', ts: T, n: 'x' })}.abc`],
    ['missing mid', `${enc({ v: 1, kid: 'k1', ts: T, n: 'x' })}.abc`],
    ['mid a number', `${enc({ v: 1, mid: 5, kid: 'k1', ts: T, n: 'x' })}.abc`],
    ['missing kid', `${enc({ v: 1, mid: MID, ts: T, n: 'x' })}.abc`],
    ['missing nonce', `${enc({ v: 1, mid: MID, kid: 'k1', ts: T })}.abc`],
    ['time as text', `${enc({ v: 1, mid: MID, kid: 'k1', ts: String(T), n: 'x' })}.abc`],
    ['time with a fraction', `${enc({ v: 1, mid: MID, kid: 'k1', ts: T + 0.5, n: 'x' })}.abc`],
    ['longer than 1024', `${'a'.repeat(1020)}.abcd`],
    ['a web link', 'https://example.com/x.y'],
  ];
  it.each(bad)('refuses %s as QR_MALFORMED', async (_name, qr) => {
    const p = await phone();
    expect(await check(qr, p.lookupDriver, T)).toBe('QR_MALFORMED');
    expect(p.lookups).toEqual([]); // nothing is looked up for a code that is not even well formed
  });

  it('refuses a non-string (from a bad scanner input)', async () => {
    const p = await phone();
    expect(await check(undefined as unknown as string, p.lookupDriver, T)).toBe('QR_MALFORMED');
    expect(await check(123 as unknown as string, p.lookupDriver, T)).toBe('QR_MALFORMED');
  });

  it('reads a good code without checking it', async () => {
    const p = await phone();
    const qr = await p.qr(T, { nonce: 'n0nce' });
    expect(parseQr(qr).payload).toEqual({ v: 1, mid: MID, kid: 'k1', ts: T, n: 'n0nce' });
    expect(qr.length).toBeLessThan(300); // small enough for a dense but readable QR
  });

  it('cuts the time to whole seconds when it makes the code', async () => {
    const p = await phone();
    expect(parseQr(await p.qr(T + 0.999)).payload.ts).toBe(T);
  });

  it('gives a new random nonce to every code', async () => {
    const p = await phone();
    const nonces = new Set(await Promise.all(Array.from({ length: 50 }, async () => parseQr(await p.qr(T)).payload.n)));
    expect(nonces.size).toBe(50);
  });
});

describe('scanning: who it belongs to and the signature', () => {
  const T = 1_800_000_000;

  it('accepts a good code', async () => {
    const p = await phone();
    expect(await check(await p.qr(T), p.lookupDriver, T)).toBe('OK');
  });

  it('unknown driver: DRIVER_NOT_ACTIVE', async () => {
    const p = await phone();
    expect(await check(await p.qr(T, { mid: 'someone-else' }), p.lookupDriver, T)).toBe('DRIVER_NOT_ACTIVE');
  });

  it.each(['pending', 'rejected', 'suspended', 'banned'])('driver %s: DRIVER_NOT_ACTIVE', async (status) => {
    const p = await phone({ status });
    expect(await check(await p.qr(T), p.lookupDriver, T)).toBe('DRIVER_NOT_ACTIVE');
  });

  it('a key id the driver does not have: QR_SIGNATURE_INVALID', async () => {
    const p = await phone();
    expect(await check(await p.qr(T, { kid: 'k-other' }), p.lookupDriver, T)).toBe('QR_SIGNATURE_INVALID');
  });

  it('a cancelled phone: DEVICE_REVOKED, even with a good signature', async () => {
    const p = await phone({ revoked: true });
    expect(await check(await p.qr(T), p.lookupDriver, T)).toBe('DEVICE_REVOKED');
  });

  it('a second phone of the same driver works with its own key; the first still works until cancelled', async () => {
    const p = await phone();
    const two = await generateDeviceKeyPair();
    p.dir.keys.push({ kid: 'k2', publicJwk: two.publicJwk, revoked: false });
    const q2 = await createQr(two.privateKey, { memberId: MID, kid: 'k2', nowSec: T });
    expect(await check(q2, p.lookupDriver, T)).toBe('OK');
    expect(await check(await p.qr(T), p.lookupDriver, T)).toBe('OK');
    p.dir.keys[0]!.revoked = true;
    expect(await check(await p.qr(T), p.lookupDriver, T)).toBe('DEVICE_REVOKED');
    expect(await check(q2, p.lookupDriver, T)).toBe('OK');
  });

  it('a code signed by the second phone but naming the first phone\'s key: QR_SIGNATURE_INVALID', async () => {
    const p = await phone();
    const two = await generateDeviceKeyPair();
    const q = await createQr(two.privateKey, { memberId: MID, kid: 'k1', nowSec: T });
    expect(await check(q, p.lookupDriver, T)).toBe('QR_SIGNATURE_INVALID');
  });

  it('changing any part of the payload breaks the signature', async () => {
    const p = await phone();
    const good = await p.qr(T, { nonce: 'abc' });
    const sig = good.split('.')[1]!;
    for (const change of [{ ts: T + 1 }, { n: 'abd' }, { kid: 'k1' /* same */, ts: T - 3600 }]) {
      const forged = `${enc({ ...parseQr(good).payload, ...change })}.${sig}`;
      expect(await check(forged, p.lookupDriver, T)).toBe('QR_SIGNATURE_INVALID');
    }
  });

  it('a damaged signature: QR_SIGNATURE_INVALID (wrong length, wrong letters, another code\'s)', async () => {
    const p = await phone();
    const [body, sig] = (await p.qr(T)).split('.') as [string, string];
    const other = (await p.qr(T)).split('.')[1]!;
    const flip = (s: string) => (s[0] === 'A' ? 'B' : 'A') + s.slice(1);
    for (const s of [sig.slice(0, -2), `${sig}AA`, flip(sig), other, '!!!', 'A'.repeat(86)]) {
      expect(await check(`${body}.${s}`, p.lookupDriver, T), s.slice(0, 8)).toBe('QR_SIGNATURE_INVALID');
    }
  });

  it('a signed but well-formed payload with extra fields still passes (old app versions add nothing harmful)', async () => {
    const p = await phone();
    const q = await p.signed({ v: 1, mid: MID, kid: 'k1', ts: T, n: 'x', extra: 'ignored' });
    expect(await check(q, p.lookupDriver, T)).toBe('OK');
  });
});

describe('scanning: time (the phone clock against the cashier or server clock)', () => {
  const T = 1_800_000_000;
  const cases: [string, number, number, string][] = [
    // [case, window (s), code age in seconds (negative = dated ahead), expected]
    ['just made', 3600, 0, 'OK'],
    ['59 minutes old', 3600, 59 * 60, 'OK'],
    ['exactly one hour old', 3600, 3600, 'OK'],
    ['one hour and one second', 3600, 3601, 'QR_EXPIRED'],
    ['one day old', 3600, 86_400, 'QR_EXPIRED'],
    ['phone two minutes ahead', 3600, -120, 'OK'],
    ['phone two minutes and a second ahead', 3600, -121, 'QR_EXPIRED'],
    ['phone one hour ahead', 3600, -3600, 'QR_EXPIRED'],
    ['short window: 60 s old', 60, 60, 'OK'],
    ['short window: 61 s old', 60, 61, 'QR_EXPIRED'],
    ['short window: 60 s ahead', 60, -60, 'OK'],
    ['short window: 61 s ahead (the window is the limit, not two minutes)', 60, -61, 'QR_EXPIRED'],
  ];
  it.each(cases)('%s (window %i s, age %i s): %s', async (_name, windowSec, age, expected) => {
    const p = await phone();
    expect(await check(await p.qr(T - age), p.lookupDriver, T, windowSec)).toBe(expected);
  });

  it('shortening the life in the settings ends codes already on phones', async () => {
    const p = await phone();
    const qr = await p.qr(T - 10 * 60); // made 10 minutes ago under a one-hour life
    expect(await check(qr, p.lookupDriver, T, 3600)).toBe('OK');
    expect(await check(qr, p.lookupDriver, T, 300)).toBe('QR_EXPIRED');
  });

  it('a phone whose clock correction is stale by more than the life gets every code refused', async () => {
    const p = await phone();
    const offBy = 2 * 3600; // phone thinks it is two hours earlier than the server
    expect(await check(await p.qr(T - offBy), p.lookupDriver, T)).toBe('QR_EXPIRED');
    expect(await check(await p.qr(T + offBy), p.lookupDriver, T)).toBe('QR_EXPIRED');
  });

  it('the time check comes after the signature: an expired forged code is reported as forged', async () => {
    const p = await phone();
    const [, sig] = (await p.qr(T)).split('.');
    expect(await check(`${enc({ v: 1, mid: MID, kid: 'k1', ts: T - 99_999, n: 'x' })}.${sig}`, p.lookupDriver, T)).toBe('QR_SIGNATURE_INVALID');
  });
});

describe('scanning: the same code twice (replay)', () => {
  const T = 1_800_000_000;

  it('the second scan of the same code is refused; another code of the same driver is fine', async () => {
    const p = await phone();
    const cache = new MemoryReplayCache(3600);
    const opts = { nowSec: T, windowSec: 3600, lookupDriver: p.lookupDriver, replayCache: cache };
    const a = await p.qr(T), b = await p.qr(T);
    expect(await code(verifyQr(a, opts))).toBe('OK');
    expect(await code(verifyQr(a, opts))).toBe('QR_REPLAYED');
    expect(await code(verifyQr(b, opts))).toBe('OK');
  });

  it('the same nonce from two different drivers is not a replay', async () => {
    const cache = new MemoryReplayCache(3600);
    expect(cache.checkAndAdd('driver-a', 'same', T)).toBe(false);
    expect(cache.checkAndAdd('driver-b', 'same', T)).toBe(false);
    expect(cache.checkAndAdd('driver-a', 'same', T)).toBe(true);
  });

  it('a refused code (expired, forged) does not use up the nonce', async () => {
    const p = await phone();
    const cache = new MemoryReplayCache(3600);
    const old = await p.qr(T - 4000, { nonce: 'keep' });
    expect(await code(verifyQr(old, { nowSec: T, windowSec: 3600, lookupDriver: p.lookupDriver, replayCache: cache }))).toBe('QR_EXPIRED');
    expect(cache.checkAndAdd(MID, 'keep', T)).toBe(false);
  });

  it('the cache forgets after its window, when the code has expired anyway', async () => {
    const cache = new MemoryReplayCache(60);
    expect(cache.checkAndAdd(MID, 'n', T)).toBe(false);
    expect(cache.checkAndAdd(MID, 'n', T + 60)).toBe(true);
    expect(cache.checkAndAdd(MID, 'n', T + 61 + 60)).toBe(false);
  });

  it('works for an async cache (the server\'s database)', async () => {
    const p = await phone();
    const seen = new Set<string>();
    const replayCache = { checkAndAdd: async (m: string, n: string) => { const k = `${m}:${n}`; const had = seen.has(k); seen.add(k); return had; } };
    const qr = await p.qr(T);
    const opts = { nowSec: T, windowSec: 3600, lookupDriver: async (id: string) => p.lookupDriver(id), replayCache };
    expect(await code(verifyQr(qr, opts))).toBe('OK');
    expect(await code(verifyQr(qr, opts))).toBe('QR_REPLAYED');
  });
});

describe('scanning: printed cards', () => {
  const ok = `${CARD_PREFIX}${'aZ09_-'.repeat(3)}aZ09`;
  it.each([
    [ok, true],
    [`${CARD_PREFIX}${'A'.repeat(22)}`, true],
    [`${CARD_PREFIX}${'A'.repeat(21)}`, false],
    [`${CARD_PREFIX}${'A'.repeat(23)}`, false],
    [`t5c1.${'A'.repeat(22)}`, false],
    [`T5C1.${'A'.repeat(21)}=`, false],
    [`T5C1.${'A'.repeat(21)}.`, false],
    [` T5C1.${'A'.repeat(22)}`, false],
    [`T5C1.${'A'.repeat(22)}\n`, false],
    ['', false],
  ])('%j is a card code: %s', (text, yes) => {
    expect(isCardCode(text)).toBe(yes);
  });

  it('a card code is not a phone code', async () => {
    const p = await phone();
    expect(await check(`${CARD_PREFIX}${'A'.repeat(22)}`, p.lookupDriver, 0)).toBe('QR_MALFORMED');
  });
});
