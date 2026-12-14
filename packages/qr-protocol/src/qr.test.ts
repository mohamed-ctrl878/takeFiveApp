import { describe, expect, it } from 'vitest';
import type { DomainError } from '@tf/domain';
import { createQr, generateDeviceKeyPair, MemoryReplayCache, verifyQr, type DriverDirectoryEntry } from './index.js';

async function setup(status = 'approved', revoked = false) {
  const { privateKey, publicJwk } = await generateDeviceKeyPair();
  const dir: DriverDirectoryEntry = { memberId: 'm1', status, keys: [{ kid: 'k1', publicJwk, revoked }] };
  return { privateKey, lookupDriver: (id: string) => (id === 'm1' ? dir : undefined) };
}
async function code(p: Promise<unknown>) { try { await p; return 'OK'; } catch (e) { return (e as DomainError).code; } }

describe('qr protocol', () => {
  it('round trips', async () => {
    const s = await setup();
    const qr = await createQr(s.privateKey, { memberId: 'm1', kid: 'k1', nowSec: 1000 });
    expect(qr.length).toBeLessThan(300);
    const p = await verifyQr(qr, { nowSec: 1030, windowSec: 60, lookupDriver: s.lookupDriver });
    expect(p.mid).toBe('m1');
  });
  it('rejects expired', async () => {
    const s = await setup();
    const qr = await createQr(s.privateKey, { memberId: 'm1', kid: 'k1', nowSec: 1000 });
    expect(await code(verifyQr(qr, { nowSec: 1061, windowSec: 60, lookupDriver: s.lookupDriver }))).toBe('QR_EXPIRED');
  });
  it('lives for the whole window but cannot be post-dated', async () => {
    const s = await setup();
    const qr = await createQr(s.privateKey, { memberId: 'm1', kid: 'k1', nowSec: 10_000 });
    const at = (nowSec: number) => code(verifyQr(qr, { nowSec, windowSec: 3600, lookupDriver: s.lookupDriver }));
    expect(await at(13_600)).toBe('OK');
    expect(await at(13_601)).toBe('QR_EXPIRED');
    expect(await at(9_900)).toBe('OK');
    expect(await at(9_800)).toBe('QR_EXPIRED');
  });
  it('rejects tampered payload', async () => {
    const s = await setup();
    const qr = await createQr(s.privateKey, { memberId: 'm1', kid: 'k1', nowSec: 1000 });
    const other = await createQr(s.privateKey, { memberId: 'm1', kid: 'k1', nowSec: 1001 });
    const forged = `${other.split('.')[0]}.${qr.split('.')[1]}`;
    expect(await code(verifyQr(forged, { nowSec: 1000, windowSec: 60, lookupDriver: s.lookupDriver }))).toBe('QR_SIGNATURE_INVALID');
  });
  it('rejects a key from another device', async () => {
    const s = await setup();
    const attacker = await generateDeviceKeyPair();
    const qr = await createQr(attacker.privateKey, { memberId: 'm1', kid: 'k1', nowSec: 1000 });
    expect(await code(verifyQr(qr, { nowSec: 1000, windowSec: 60, lookupDriver: s.lookupDriver }))).toBe('QR_SIGNATURE_INVALID');
  });
  it('rejects replay', async () => {
    const s = await setup();
    const cache = new MemoryReplayCache(120);
    const qr = await createQr(s.privateKey, { memberId: 'm1', kid: 'k1', nowSec: 1000 });
    const opts = { nowSec: 1000, windowSec: 60, lookupDriver: s.lookupDriver, replayCache: cache };
    expect(await code(verifyQr(qr, opts))).toBe('OK');
    expect(await code(verifyQr(qr, opts))).toBe('QR_REPLAYED');
  });
  it('rejects unapproved driver and revoked key', async () => {
    const a = await setup('pending');
    const qa = await createQr(a.privateKey, { memberId: 'm1', kid: 'k1', nowSec: 1000 });
    expect(await code(verifyQr(qa, { nowSec: 1000, windowSec: 60, lookupDriver: a.lookupDriver }))).toBe('DRIVER_NOT_ACTIVE');
    const b = await setup('approved', true);
    const qb = await createQr(b.privateKey, { memberId: 'm1', kid: 'k1', nowSec: 1000 });
    expect(await code(verifyQr(qb, { nowSec: 1000, windowSec: 60, lookupDriver: b.lookupDriver }))).toBe('DEVICE_REVOKED');
  });
  it('rejects garbage', async () => {
    const s = await setup();
    expect(await code(verifyQr('nope', { nowSec: 0, windowSec: 60, lookupDriver: s.lookupDriver }))).toBe('QR_MALFORMED');
  });
});
