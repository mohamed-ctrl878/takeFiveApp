import { describe, expect, it } from 'vitest';
import {
  assertPlausibleOccurredAt, assertScannerCaps, assertWithdrawalAmount, computeReward,
  cooldownState, DomainError, nextWithdrawalStatus, priceOrder, releasesFunds,
} from './index.js';

const vc = { id: 'vc1', rewardPoints: 30, rewardCashMinor: 8000, active: true };
const code = (fn: () => unknown) => { try { fn(); } catch (e) { return (e as DomainError).code; } return 'OK'; };

describe('computeReward', () => {
  it('BR-1 points only', () => expect(computeReward('POINTS', vc)).toEqual({ points: 30, cashMinor: 0 }));
  it('BR-2 points and cash', () => expect(computeReward('POINTS_AND_CASH', vc)).toEqual({ points: 30, cashMinor: 8000 }));
  it('NONE grants nothing', () => expect(computeReward('NONE', vc)).toEqual({ points: 0, cashMinor: 0 }));
  it('rejects override when bounds are 0', () =>
    expect(code(() => computeReward('POINTS', vc, { override: { points: 31 }, overrideMaxPct: 0 }))).toBe('OVERRIDE_OUT_OF_BOUNDS'));
  it('accepts override within bounds', () =>
    expect(computeReward('POINTS_AND_CASH', vc, { override: { points: 33, cashMinor: 7200 }, overrideMaxPct: 10 }))
      .toEqual({ points: 33, cashMinor: 7200 }));
  it('rejects cash on POINTS outcome', () =>
    expect(code(() => computeReward('POINTS', vc, { override: { cashMinor: 100 }, overrideMaxPct: 100 }))).toBe('VALIDATION_FAILED'));
  it('rejects inactive class', () => expect(code(() => computeReward('POINTS', { ...vc, active: false }))).toBe('VALIDATION_FAILED'));
});

describe('cooldown', () => {
  const t0 = new Date('2026-12-11T10:00:00Z');
  it('inactive with no previous reward', () => expect(cooldownState(null, t0, 360).active).toBe(false));
  it('active inside window', () => {
    const s = cooldownState(t0, new Date('2026-12-11T15:59:59Z'), 360);
    expect(s.active).toBe(true);
    expect(s.nextEligibleAt?.toISOString()).toBe('2026-12-11T16:00:00.000Z');
  });
  it('inactive at boundary', () => expect(cooldownState(t0, new Date('2026-12-11T16:00:00Z'), 360).active).toBe(false));
});

describe('scanner caps', () => {
  const caps = { scannerDailyGrantCap: 2, scannerDailyCashCapMinor: 10000 };
  it('allows under cap', () => expect(code(() => assertScannerCaps({ grantsToday: 1, cashTodayMinor: 0 }, { points: 1, cashMinor: 0 }, caps))).toBe('OK'));
  it('blocks grant count', () => expect(code(() => assertScannerCaps({ grantsToday: 2, cashTodayMinor: 0 }, { points: 1, cashMinor: 0 }, caps))).toBe('LIMIT_EXCEEDED'));
  it('blocks cash', () => expect(code(() => assertScannerCaps({ grantsToday: 0, cashTodayMinor: 5000 }, { points: 1, cashMinor: 5001 }, caps))).toBe('LIMIT_EXCEEDED'));
});

describe('priceOrder', () => {
  const catalog = new Map([
    ['tea', { id: 'tea', nameAr: 'شاي', pricePoints: 10, priceCashMinor: 1500, active: true }],
    ['cig', { id: 'cig', nameAr: 'سجائر', pricePoints: null, priceCashMinor: 9000, active: true }],
    ['old', { id: 'old', nameAr: 'قديم', pricePoints: 5, priceCashMinor: null, active: false }],
  ]);
  it('prices and merges lines', () => {
    const o = priceOrder([{ itemId: 'tea', qty: 2 }, { itemId: 'tea', qty: 1 }], catalog, 'POINTS');
    expect(o.total).toBe(30);
    expect(o.lines).toHaveLength(1);
  });
  it('BR-6 points only for points-priced items', () =>
    expect(code(() => priceOrder([{ itemId: 'cig', qty: 1 }], catalog, 'POINTS'))).toBe('ITEM_NOT_PRICED_IN_ASSET'));
  it('rejects inactive', () => expect(code(() => priceOrder([{ itemId: 'old', qty: 1 }], catalog, 'POINTS'))).toBe('ITEM_UNAVAILABLE'));
  it('rejects bad qty', () => expect(code(() => priceOrder([{ itemId: 'tea', qty: 0 }], catalog, 'EGP'))).toBe('VALIDATION_FAILED'));
});

describe('withdrawals', () => {
  it('follows state machine', () => {
    expect(nextWithdrawalStatus('pending', 'approve')).toBe('approved');
    expect(nextWithdrawalStatus('approved', 'pay')).toBe('paid');
    expect(code(() => nextWithdrawalStatus('paid', 'reject'))).toBe('INVALID_STATE');
    expect(code(() => nextWithdrawalStatus('approved', 'cancel'))).toBe('INVALID_STATE');
  });
  it('release on reject/cancel', () => {
    expect(releasesFunds('rejected')).toBe(true);
    expect(releasesFunds('paid')).toBe(false);
  });
  it('minimum', () => expect(code(() => assertWithdrawalAmount(100, 5000))).toBe('AMOUNT_BELOW_MINIMUM'));
});

describe('clock', () => {
  const now = new Date('2026-12-11T12:00:00Z');
  const opts = { maxOfflineHours: 24, maxClockSkewSec: 120 };
  it('accepts recent', () => expect(code(() => assertPlausibleOccurredAt(new Date('2026-12-11T11:00:00Z'), now, opts))).toBe('OK'));
  it('rejects future', () => expect(code(() => assertPlausibleOccurredAt(new Date('2026-12-11T12:10:00Z'), now, opts))).toBe('CLOCK_SUSPECT'));
  it('rejects too old', () => expect(code(() => assertPlausibleOccurredAt(new Date('2026-12-10T10:00:00Z'), now, opts))).toBe('CLOCK_SUSPECT'));
});
