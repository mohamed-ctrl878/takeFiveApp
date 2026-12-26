import { DomainError } from '@tf/domain';
import { many, one, pool, type Db } from '../db.js';
import { config } from '../config.js';
import { getObject } from '../lib/storage.js';
import { licenseReader, sameName, type LicenseFields } from '../lib/license-reader.js';

/** Reads per member in 24 hours: enough to retake a blurred photo a few times, and a ceiling on the bill. */
export const LICENSE_READS_PER_DAY = 10;

const MEDIA: Record<string, 'image/jpeg' | 'image/png' | 'image/webp'> = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

/**
 * Reads the license photo the member just uploaded and returns the fields for the form. Runs outside a transaction:
 * the read takes seconds. Every try is kept (also a failed one), for the daily count and the administration.
 */
export async function readLicensePhoto(userId: string, key: string): Promise<LicenseFields & { read_id: string }> {
  const reader = licenseReader();
  if (!reader) throw new DomainError('FEATURE_OFF', 'Reading the license photo is not turned on');
  const used = await one(pool, `SELECT count(*)::int AS n FROM license_reads WHERE user_id = $1 AND created_at > now() - interval '1 day'`, [userId]);
  if (used.n >= LICENSE_READS_PER_DAY) throw new DomainError('LIMIT_EXCEEDED', 'Too many license reads today', { limit: LICENSE_READS_PER_DAY });
  const image = await getObject(key);
  const model = config.licenseReader.provider === 'claude' ? config.licenseReader.model : config.licenseReader.provider;
  const started = Date.now();
  let fields: LicenseFields;
  try {
    fields = await reader(image, MEDIA[key.split('.').pop()!]!);
  } catch (e) {
    await pool.query(`INSERT INTO license_reads (user_id, image_key, ok, error, model, ms) VALUES ($1,$2,false,$3,$4,$5)`,
      [userId, key, String((e as Error)?.message ?? e).slice(0, 300), model, Date.now() - started]);
    throw new DomainError('READ_FAILED', 'The license photo could not be read');
  }
  const r = await one(pool, `INSERT INTO license_reads (user_id, image_key, ok, result, model, ms) VALUES ($1,$2,true,$3,$4,$5) RETURNING id`,
    [userId, key, JSON.stringify(fields), model, Date.now() - started]);
  return { read_id: r.id, ...fields };
}

const digits = (s: string) => s.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[^0-9A-Za-z]/g, '').toUpperCase();

/**
 * For the administration: what the photo of the member's current license says, beside what they typed.
 * A match is null when the photo did not show that field (or the member left it empty).
 */
export async function licenseCheck(c: Db, userId: string, imageKey: string | null, typed: { name: string; license_no: string | null; national_id: string | null }) {
  if (!imageKey) return null;
  const [r] = await many(c, `SELECT result, created_at FROM license_reads WHERE user_id = $1 AND image_key = $2 AND ok ORDER BY created_at DESC LIMIT 1`, [userId, imageKey]);
  if (!r) return null;
  const f = r.result as LicenseFields;
  const eq = (read: string | null, mine: string | null, cmp: (a: string, b: string) => boolean) => (read && mine ? cmp(read, mine) : null);
  return {
    ...f,
    read_at: r.created_at as Date,
    matches: {
      name: eq(f.name, typed.name, sameName),
      license_no: eq(f.license_no, typed.license_no, (a, b) => digits(a) === digits(b)),
      national_id: eq(f.national_id, typed.national_id, (a, b) => digits(a) === digits(b)),
    },
    expired: f.expiry_date ? f.expiry_date < new Date().toISOString().slice(0, 10) : null,
  };
}
