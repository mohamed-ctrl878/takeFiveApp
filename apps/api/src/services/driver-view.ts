import type { DriverView } from '@tf/domain';
import type pg from 'pg';
import type { Db } from '../db.js';
import { getRest } from './settings.js';

/**
 * What the driver app may show (administration › settings). Seeing only: the ledger, food and the
 * ranking go on unchanged; a hidden part is left out by the server, not just by the screen.
 */
export async function driverView(c: Db | pg.Pool): Promise<DriverView> {
  return (await getRest(c)).settings.driverView;
}

type Asset = 'POINTS' | 'EGP';
export const assetShown = (v: DriverView, asset: Asset): boolean => (asset === 'POINTS' ? v.points : v.cash);

/** A hidden balance is null. */
export function maskBalance(v: DriverView, b: { points: number; cash_minor: number }): { points: number | null; cash_minor: number | null } {
  return { points: v.points ? b.points : null, cash_minor: v.cash ? b.cash_minor : null };
}

export interface Notice { kind: string; title: string; body: string; data: Record<string, unknown> }

/** A notification to a driver without the amounts the administration hides. */
export function maskNotice<T extends Notice>(v: DriverView, n: T): T {
  const data = n.data ?? {};
  if ((n.kind === 'grant' || n.kind === 'adjustment') && typeof data.asset === 'string' && !assetShown(v, data.asset as Asset)) {
    const { amount: _amount, ...rest } = data;
    return { ...n, body: n.kind === 'grant' ? 'تمت إضافة رصيد إلى حسابك' : n.body, data: rest };
  }
  if (n.kind === 'deduct' && typeof data.asset === 'string' && !assetShown(v, data.asset as Asset)) {
    const { amount: _amount, ...rest } = data;
    return { ...n, body: 'تم خصم جزء من رصيدك', data: rest };
  }
  if (n.kind === 'food' && !v.food) return { ...n, body: '' };
  return n;
}

/** Kinds whose text can carry something the administration hides. */
export const MASKED_KINDS = new Set(['grant', 'adjustment', 'deduct', 'food']);
