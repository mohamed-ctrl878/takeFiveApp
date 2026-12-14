import { DomainError } from '@tf/domain';
import { CARD_PREFIX, cardLinkMessage, importPublicKey, isCardCode, verifyBytes } from '@tf/qr-protocol';
import { many, one, type Db } from '../db.js';
import { decryptField, encryptField, randomToken, sha256 } from '../lib/crypto.js';
import { audit, type AuditActor } from './audit.js';
import { notifyUser } from './notify.js';

/** Number as printed on the card. */
export const serialText = (n: number) => String(n).padStart(5, '0');

export async function createCards(c: Db, count: number, actor: AuditActor): Promise<{ id: string; serial: number }[]> {
  const out: { id: string; serial: number }[] = [];
  for (let i = 0; i < count; i++) {
    const code = CARD_PREFIX + randomToken(16);
    out.push((await one(c, `INSERT INTO cards (code_hash, code_enc, created_by) VALUES ($1,$2,$3) RETURNING id, serial`,
      [sha256(code), encryptField(code), actor.userId ?? null]))!);
  }
  await audit(c, actor, 'card.create', 'card', null, { count, from: out[0]!.serial, to: out[out.length - 1]!.serial });
  return out;
}

/** Codes for printing. Anyone holding a code can use the card, so every print is audited and cancelled cards are refused. */
export async function cardsForPrint(c: Db, ids: string[], actor: AuditActor) {
  const rows = await many(c,
    `SELECT k.id, k.serial, k.code_enc, k.user_id, u.name, p.member_type FROM cards k LEFT JOIN users u ON u.id = k.user_id LEFT JOIN driver_profiles p ON p.user_id = k.user_id
     WHERE k.id = ANY($1::uuid[]) AND k.status <> 'cancelled' ORDER BY k.serial`, [ids]);
  if (rows.length !== new Set(ids).size) throw new DomainError('CARD_CANCELLED', 'A card is cancelled or missing');
  await audit(c, actor, 'card.print', 'card', rows.length === 1 ? rows[0].id : null, { count: rows.length, from: rows[0].serial, to: rows[rows.length - 1].serial });
  return rows.map((r) => ({ id: r.id, serial: r.serial as number, code: decryptField(r.code_enc), name: r.name as string | null, member_type: r.member_type as string | null }));
}

const by = { code: 'code_hash', serial: 'serial', id: 'id' } as const;
async function lockCard(c: Db, key: keyof typeof by, value: string | number) {
  const k = await one(c, `SELECT id, serial, status, user_id FROM cards WHERE ${by[key]} = $1 FOR UPDATE`, [value]);
  if (!k) throw new DomainError('NOT_FOUND', 'Card not found');
  return k;
}

/** One card, one account, and one working card per account. Linking the same card to the same account again is a no-op. */
export async function linkCard(c: Db, a: { key: 'code' | 'serial' | 'id'; value: string | number; userId: string; actor: AuditActor }) {
  const u = await one(c, `SELECT p.verification_status FROM users u JOIN driver_profiles p ON p.user_id = u.id WHERE u.id = $1 FOR UPDATE OF u`, [a.userId]);
  if (!u) throw new DomainError('NOT_FOUND', 'Account not found');
  if (u.verification_status !== 'approved') throw new DomainError('DRIVER_NOT_ACTIVE', 'Account is not approved');
  if (a.key === 'code' && !isCardCode(String(a.value))) throw new DomainError('CARD_UNKNOWN', 'Not a card');
  let k;
  try { k = await lockCard(c, a.key, a.key === 'code' ? sha256(String(a.value)) : a.value); } catch { throw new DomainError('CARD_UNKNOWN', 'No such card'); }
  if (k.status === 'cancelled') throw new DomainError('CARD_CANCELLED', 'Card is cancelled');
  if (k.status === 'linked') {
    if (k.user_id !== a.userId) throw new DomainError('CARD_TAKEN', 'Card belongs to another account');
    return { id: k.id as string, serial: k.serial as number };
  }
  if (await one(c, `SELECT 1 FROM cards WHERE user_id = $1 AND status = 'linked'`, [a.userId])) throw new DomainError('CARD_EXISTS', 'Account already has a card');
  await c.query(`UPDATE cards SET status = 'linked', user_id = $2, linked_by = $3, linked_at = now() WHERE id = $1`, [k.id, a.userId, a.actor.userId]);
  await audit(c, a.actor, 'card.link', 'card', k.id, { serial: k.serial });
  await notifyUser(c, a.userId, 'card.linked', 'تم ربط كارت مطبوع بحسابك', `كارت رقم ${serialText(k.serial)}. إذا لم تطلب ذلك فألغه فوراً من الصفحة الرئيسية.`, { card_id: k.id });
  return { id: k.id as string, serial: k.serial as number };
}

/** The phone signs the card code, so a stolen login on an unapproved phone cannot make itself a card. */
export async function linkOwnCard(c: Db, a: { code: string; kid: string; signature: string; userId: string; actor: AuditActor }) {
  const key = await one(c, `SELECT public_jwk FROM driver_devices WHERE user_id = $1 AND kid = $2 AND status = 'active'`, [a.userId, a.kid]);
  if (!key) throw new DomainError('DEVICE_REVOKED', 'Device key not active');
  const ok = await verifyBytes(await importPublicKey(key.public_jwk), new Uint8Array(new TextEncoder().encode(cardLinkMessage(a.code))), a.signature);
  if (!ok) throw new DomainError('QR_SIGNATURE_INVALID', 'Signature invalid');
  return linkCard(c, { key: 'code', value: a.code, userId: a.userId, actor: a.actor });
}

/** Permanent. `ownerId` limits it to the caller's own card. */
export async function cancelCard(c: Db, a: { id: string; ownerId?: string; reason?: string; actor: AuditActor }) {
  const k = await lockCard(c, 'id', a.id);
  if (a.ownerId && k.user_id !== a.ownerId) throw new DomainError('NOT_FOUND', 'Card not found');
  if (k.status === 'cancelled') return;
  await c.query(`UPDATE cards SET status = 'cancelled', cancelled_by = $2, cancelled_at = now(), cancel_reason = $3 WHERE id = $1`, [k.id, a.actor.userId, a.reason ?? null]);
  await audit(c, a.actor, 'card.cancel', 'card', k.id, { serial: k.serial, reason: a.reason });
  if (k.user_id) await notifyUser(c, k.user_id, 'card.cancelled', 'تم إلغاء الكارت المطبوع', `كارت رقم ${serialText(k.serial)} لم يعد يعمل.`, { card_id: k.id });
}

export const cardOf = (c: Db, userId: string) =>
  one(c, `SELECT id, serial, linked_at FROM cards WHERE user_id = $1 AND status = 'linked'`, [userId]);

/** A scanned card. The lock makes "cancel" and "use" follow each other, never overlap. */
export async function resolveCard(c: Db, code: string): Promise<{ userId: string; serial: number }> {
  const k = await one(c,
    `SELECT k.serial, k.status, k.user_id, u.status AS user_status, p.verification_status FROM cards k
     LEFT JOIN users u ON u.id = k.user_id LEFT JOIN driver_profiles p ON p.user_id = k.user_id WHERE k.code_hash = $1 FOR SHARE OF k`, [sha256(code)]);
  if (!k) throw new DomainError('CARD_UNKNOWN', 'No such card');
  if (k.status === 'cancelled') throw new DomainError('CARD_CANCELLED', 'Card is cancelled');
  if (k.status === 'blank') throw new DomainError('CARD_NOT_LINKED', 'Card is not linked yet');
  if (k.verification_status !== 'approved' || k.user_status !== 'active') throw new DomainError('DRIVER_NOT_ACTIVE', 'Account is not active');
  return { userId: k.user_id, serial: k.serial };
}
