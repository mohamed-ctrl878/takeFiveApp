import Anthropic from '@anthropic-ai/sdk';
import { DomainError } from '@tf/domain';
import { config } from '../config.js';

/** What a license photo gives the registration form. A field the photo does not show clearly is null. */
export interface LicenseFields {
  readable: boolean;
  name: string | null;
  license_no: string | null;
  national_id: string | null;
  /** YYYY-MM-DD */
  expiry_date: string | null;
}

export type LicenseReader = (image: Buffer, mediaType: 'image/jpeg' | 'image/png' | 'image/webp') => Promise<LicenseFields>;

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['readable', 'name', 'license_no', 'national_id', 'expiry_date'],
  properties: {
    readable: { type: 'boolean', description: 'false when this is not a driving license or it cannot be read' },
    name: { type: ['string', 'null'], description: "the holder's full name exactly as written (Arabic)" },
    license_no: { type: ['string', 'null'], description: 'the license number, if the card shows one separate from the national ID' },
    national_id: { type: ['string', 'null'], description: 'the 14-digit national ID number, Western digits only' },
    expiry_date: { type: ['string', 'null'], description: 'the license end date as YYYY-MM-DD' },
  },
} as const;

const PROMPT = `This is a photo of an Egyptian driving license, taken by its holder to register in an app.
Read the holder's details from it. Copy text exactly as printed; write every number with Western digits (0-9).
Use null for any field you cannot read with confidence: never guess or fill in a value that is not on the card.
If the photo is not a driving license, or nothing on it can be read, set readable to false and every field to null.`;

let client: Anthropic | undefined;

/** Claude reads the photo. Opus 5.5 at low effort: accurate on Arabic cards and fast enough for a form. */
const claudeReader: LicenseReader = async (image, mediaType) => {
  client ??= new Anthropic({ apiKey: config.licenseReader.apiKey, timeout: 30_000, maxRetries: 1 });
  const r = await client.beta.messages.create({
    model: config.licenseReader.model,
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default', // a rare safety decline is retried on another model inside the same call
    output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: mediaType, data: image.toString('base64') } },
        { type: 'text', text: PROMPT },
      ],
    }],
  });
  if (r.stop_reason === 'refusal' || r.stop_reason === 'max_tokens') throw new DomainError('READ_FAILED', `License read stopped: ${r.stop_reason}`);
  const text = r.content.find((b) => b.type === 'text');
  if (!text || text.type !== 'text') throw new DomainError('READ_FAILED', 'License read returned no text');
  return clean(JSON.parse(text.text));
};

/** Staging and tests only: a fixed answer, so the browser tests run without a key or a bill. */
const fakeReader: LicenseReader = async (image) => {
  if (image.length < 50) return { readable: false, name: null, license_no: null, national_id: null, expiry_date: null };
  return { readable: true, name: 'سائق من صورة الرخصة', license_no: 'RL-204816', national_id: '29001011234567', expiry_date: '2030-06-30' };
};

/** Keeps what the form can use: trimmed text, digits only in the national ID, a real date. */
export function clean(v: Partial<LicenseFields>): LicenseFields {
  const text = (s: unknown, max: number) => (typeof s === 'string' && s.trim() ? s.trim().slice(0, max) : null);
  const nid = typeof v.national_id === 'string' ? v.national_id.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/\D/g, '') : '';
  const date = typeof v.expiry_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v.expiry_date) && !Number.isNaN(Date.parse(v.expiry_date)) ? v.expiry_date : null;
  const readable = v.readable === true;
  return {
    readable,
    name: readable ? text(v.name, 100) : null,
    license_no: readable ? text(v.license_no, 40) : null,
    national_id: readable && nid.length === 14 ? nid : null,
    expiry_date: readable ? date : null,
  };
}

let override: LicenseReader | null | undefined;
/** Tests: replace the reader (null = turned off). */
export function setLicenseReader(r: LicenseReader | null | undefined) { override = r; }

/** The reader in use, or null when the owner has not turned it on (no key). */
export function licenseReader(): LicenseReader | null {
  if (override !== undefined) return override;
  switch (config.licenseReader.provider) {
    case 'claude': return claudeReader;
    case 'fake': return fakeReader;
    default: return null;
  }
}

/** Arabic names compared loosely: spaces, hamza forms, taa marbuta and alif maqsura do not count. */
export function sameName(a: string, b: string) {
  const n = (s: string) => s.replace(/[ً-ٟـ]/g, '').replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/\s+/g, ' ').trim();
  const x = n(a), y = n(b);
  return x === y || (x.length >= 6 && y.length >= 6 && (x.startsWith(y) || y.startsWith(x)));
}
