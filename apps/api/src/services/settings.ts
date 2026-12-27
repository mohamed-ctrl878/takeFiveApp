import { mergeSettings, type RestSettings } from '@tf/domain';
import type pg from 'pg';
import { one, type Db } from '../db.js';

export interface RestInfo { name: string; timezone: string; settings: RestSettings }

export async function getRest(c: Db | pg.Pool): Promise<RestInfo> {
  const r = await one(c, `SELECT name, timezone, settings FROM rest_settings WHERE id = 1`);
  return { name: r.name, timezone: r.timezone, settings: mergeSettings(r.settings) };
}
