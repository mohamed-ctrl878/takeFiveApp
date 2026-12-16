import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ApiError } from './api.js';
import { errorText, reasonText } from './errors-ar.js';
import { fmtAsset, fmtMoney, fmtNum, latinNumber, statusText, toMinor } from './format.js';
import { uuidv7 } from './ids.js';
import { isCompanion } from './members.js';

describe('format', () => {
  it('reads Arabic digits and the Arabic decimal sign', () => {
    expect(latinNumber(' ١٢٫٥ ')).toBe('12.5');
    expect(latinNumber('٠١٠٩٩٩١٢٣٤٥')).toBe('01099912345');
  });
  it('turns pounds into piasters without float drift', () => {
    expect(toMinor('12.5')).toBe(1250);
    expect(toMinor(0.29)).toBe(29);
    expect(toMinor('19.99')).toBe(1999);
  });
  it('writes money, counts and food units in Arabic', () => {
    expect(fmtMoney(1250)).toBe('١٢٫٥٠ ج.م');
    expect(fmtNum(1234)).toBe('١٬٢٣٤');
    expect(fmtAsset(3, 'FOOD')).toBe('٣ صنف');
    expect(fmtAsset(50, 'POINTS')).toBe('٥٠ نقطة');
  });
  it('translates statuses and keeps unknown ones', () => {
    expect(statusText('pending')).toBe('قيد المراجعة');
    expect(statusText('something_new')).toBe('something_new');
  });
});

describe('uuidv7', () => {
  it('is a valid, time-ordered version 7 UUID', () => {
    const a = uuidv7();
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const ids = Array.from({ length: 50 }, () => uuidv7());
    expect(new Set(ids).size).toBe(50);
    const ms = (u: string) => parseInt(u.replace(/-/g, '').slice(0, 12), 16);
    expect(Math.abs(ms(a) - Date.now())).toBeLessThan(5000);
  });
});

describe('members', () => {
  it('knows companions from drivers', () => {
    expect(isCompanion('security')).toBe(true);
    expect(isCompanion('driver')).toBe(false);
    expect(isCompanion(null)).toBe(false);
  });
});

describe('Arabic error messages', () => {
  it('every error code the server can send has an Arabic message', () => {
    const src = readFileSync(new URL('../../domain/src/errors.ts', import.meta.url), 'utf8');
    const union = src.slice(src.indexOf('export type ErrorCode'), src.indexOf(';', src.indexOf('export type ErrorCode')));
    const codes = [...union.matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]!);
    expect(codes.length).toBeGreaterThan(20);
    const missing = codes.filter((c) => reasonText(c) === c);
    expect(missing).toEqual([]);
  });
  it('uses the details the server sends', () => {
    const e = new ApiError('INSUFFICIENT_FUNDS', 409, { points: 10, total: 25 });
    expect(errorText(e)).toContain('رصيده 10 نقطة والمطلوب 25');
    const login = new ApiError('UNAUTHENTICATED', 401, { reason: 'totp_invalid' });
    expect(errorText(login)).toContain('رمز تطبيق المصادقة غير صحيح');
  });
});
