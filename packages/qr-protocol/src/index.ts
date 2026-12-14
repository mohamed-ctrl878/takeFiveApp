import { DomainError } from '@tf/domain';
import { b64urlDecode, b64urlEncode, utf8 } from './b64.js';

export { b64urlDecode, b64urlEncode } from './b64.js';

/**
 * Signed driver QR (doc 05 §4): single use, with a limited life. Single-rest deployment, so no rest id in the payload.
 * QR text = base64url(payload JSON) "." base64url(ECDSA P-256 / SHA-256 signature, IEEE P1363).
 */
export interface QrPayload {
  v: 1;
  /** driver member id */
  mid: string;
  /** device key id */
  kid: string;
  /** unix seconds, corrected with the server offset */
  ts: number;
  /** 8 random bytes, base64url */
  n: string;
}

const ALG = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const SIGN = { name: 'ECDSA', hash: 'SHA-256' } as const;

function subtle(): SubtleCrypto {
  const c = globalThis.crypto;
  if (!c?.subtle) throw new Error('WebCrypto is not available');
  return c.subtle;
}

/** Generates the device key pair. The private key is non-extractable (store the CryptoKey in IndexedDB). */
export async function generateDeviceKeyPair(): Promise<{ privateKey: CryptoKey; publicJwk: JsonWebKey }> {
  const kp = (await subtle().generateKey(ALG, false, ['sign', 'verify'])) as CryptoKeyPair;
  const publicJwk = await subtle().exportKey('jwk', kp.publicKey);
  return { privateKey: kp.privateKey, publicJwk: { kty: publicJwk.kty, crv: publicJwk.crv, x: publicJwk.x, y: publicJwk.y } };
}

export async function importPublicKey(jwk: JsonWebKey): Promise<CryptoKey> {
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) throw new Error('Unsupported public key');
  return subtle().importKey('jwk', { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }, ALG, false, ['verify']);
}

function randomNonce(): string {
  const b = new Uint8Array(8);
  globalThis.crypto.getRandomValues(b);
  return b64urlEncode(b);
}

export async function signBytes(privateKey: CryptoKey, data: Uint8Array<ArrayBuffer>): Promise<string> {
  return b64urlEncode(new Uint8Array(await subtle().sign(SIGN, privateKey, data)));
}

export async function verifyBytes(publicKey: CryptoKey, data: Uint8Array<ArrayBuffer>, sigB64: string): Promise<boolean> {
  let sig: Uint8Array<ArrayBuffer>;
  try { sig = b64urlDecode(sigB64); } catch { return false; }
  if (sig.length !== 64) return false;
  return subtle().verify(SIGN, publicKey, sig, data);
}

export async function createQr(
  privateKey: CryptoKey,
  args: { memberId: string; kid: string; nowSec: number; nonce?: string },
): Promise<string> {
  const payload: QrPayload = { v: 1, mid: args.memberId, kid: args.kid, ts: Math.floor(args.nowSec), n: args.nonce ?? randomNonce() };
  const p = b64urlEncode(utf8.encode(JSON.stringify(payload)));
  const s = await signBytes(privateKey, utf8.encode(p));
  return `${p}.${s}`;
}

/** Printed cards: a permanent random code (no signature, no expiry). Only the server knows whose it is, so they need internet. */
export const CARD_PREFIX = 'T5C1.';
export const isCardCode = (s: string) => /^T5C1\.[A-Za-z0-9_-]{22}$/.test(s);
/** What the driver's phone signs to link a card to its account. */
export const cardLinkMessage = (code: string) => `card-link:${code}`;

/** Parses without verifying. Throws QR_MALFORMED. */
export function parseQr(qr: string): { payload: QrPayload; signedPart: string; signature: string } {
  if (typeof qr !== 'string' || qr.length > 1024) throw new DomainError('QR_MALFORMED');
  const parts = qr.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw new DomainError('QR_MALFORMED');
  let payload: QrPayload;
  try {
    payload = JSON.parse(utf8.decode(b64urlDecode(parts[0])));
  } catch {
    throw new DomainError('QR_MALFORMED');
  }
  if (
    !payload || payload.v !== 1 ||
    typeof payload.mid !== 'string' || typeof payload.kid !== 'string' ||
    typeof payload.n !== 'string' || !Number.isInteger(payload.ts)
  ) throw new DomainError('QR_MALFORMED');
  return { payload, signedPart: parts[0], signature: parts[1] };
}

export interface DriverDirectoryEntry {
  memberId: string;
  status: string; // must be 'approved'
  keys: { kid: string; publicJwk: JsonWebKey; revoked: boolean }[];
}

export interface ReplayCache {
  /** Returns true if (mid, nonce) was seen inside the window; otherwise records it. */
  checkAndAdd(mid: string, nonce: string, nowSec: number): boolean | Promise<boolean>;
}

/** A code dated further ahead than this is refused, so a phone cannot stretch a QR's life by post-dating it. */
const MAX_AHEAD_SEC = 120;

export interface VerifyOptions {
  nowSec: number;
  windowSec: number;
  lookupDriver: (memberId: string) => DriverDirectoryEntry | undefined | Promise<DriverDirectoryEntry | undefined>;
  replayCache?: ReplayCache;
}

/**
 * Doc 05 §4.3 steps 1-6. Same code runs on the offline scanner and the server.
 * Throws DomainError with QR_* / DRIVER_NOT_ACTIVE / DEVICE_REVOKED.
 */
export async function verifyQr(qr: string, opts: VerifyOptions): Promise<QrPayload> {
  const { payload, signedPart, signature } = parseQr(qr);
  const driver = await opts.lookupDriver(payload.mid);
  if (!driver) throw new DomainError('DRIVER_NOT_ACTIVE', 'Unknown driver');
  if (driver.status !== 'approved') throw new DomainError('DRIVER_NOT_ACTIVE', `Driver is ${driver.status}`);
  const key = driver.keys.find((k) => k.kid === payload.kid);
  if (!key) throw new DomainError('QR_SIGNATURE_INVALID', 'Unknown device key');
  if (key.revoked) throw new DomainError('DEVICE_REVOKED', 'Device key revoked');
  const pub = await importPublicKey(key.publicJwk);
  if (!(await verifyBytes(pub, utf8.encode(signedPart), signature))) throw new DomainError('QR_SIGNATURE_INVALID');
  const age = opts.nowSec - payload.ts;
  if (age > opts.windowSec || -age > Math.min(opts.windowSec, MAX_AHEAD_SEC)) throw new DomainError('QR_EXPIRED');
  if (opts.replayCache && (await opts.replayCache.checkAndAdd(payload.mid, payload.n, opts.nowSec))) {
    throw new DomainError('QR_REPLAYED');
  }
  return payload;
}

/** Simple in-memory replay cache (scanner device, tests). */
export class MemoryReplayCache implements ReplayCache {
  private seen = new Map<string, number>();
  constructor(private readonly windowSec: number) {}
  checkAndAdd(mid: string, nonce: string, nowSec: number): boolean {
    for (const [k, t] of this.seen) if (nowSec - t > this.windowSec) this.seen.delete(k);
    const key = `${mid}:${nonce}`;
    if (this.seen.has(key)) return true;
    this.seen.set(key, nowSec);
    return false;
  }
}
