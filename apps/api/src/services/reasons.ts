import { DomainError, type ReasonContext } from '@tf/domain';
import { many, one, type Db } from '../db.js';
import { getRest } from './settings.js';

/** The administration's reasons for one place, in their order. `all` includes stopped ones (the admin page). */
export const listReasons = (c: Db, context: ReasonContext, all = false) => many(c,
  `SELECT id, context, label_ar, sort, active FROM reason_options WHERE context = $1 AND ($2 OR active) ORDER BY sort, label_ar`,
  [context, all]);

/** What a cashier screen needs to show the picker. */
export async function reasonChoices(c: Db, context: ReasonContext) {
  const { settings } = await getRest(c);
  return { options: (await listReasons(c, context)).map((r) => r.label_ar as string), allow_other: settings.reasonOther[context] };
}

/**
 * A reason is one of the list's active options, or (when the list allows «أخرى») a typed reason of at least 3 letters.
 * Returns the trimmed text that is stored with the request.
 */
export async function assertReason(c: Db, context: ReasonContext, text: string | undefined): Promise<string> {
  const t = (text ?? '').trim();
  if (!t) throw new DomainError('VALIDATION_FAILED', 'A reason is required', { field: 'reason' });
  if (await one(c, `SELECT 1 FROM reason_options WHERE context = $1 AND active AND label_ar = $2`, [context, t])) return t;
  const { settings } = await getRest(c);
  if (settings.reasonOther[context] && t.length >= 3) return t;
  throw new DomainError('REASON_NOT_ALLOWED', 'Pick a reason from the list', { field: 'reason', context });
}
