import { createHmac } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DomainError } from '@tf/domain';
import { config } from '../config.js';
import { randomToken, safeEqual } from './crypto.js';

/**
 * Private object storage with short-lived signed URLs (doc 03 §6).
 * Local-disk driver; an S3-compatible driver can implement the same interface.
 */
const sign = (op: string, key: string, exp: number) =>
  createHmac('sha256', config.hashPepper).update(`${op}:${key}:${exp}`).digest('base64url');

export function newObjectKey(prefix: string, ext: string): string {
  return `${prefix}/${new Date().toISOString().slice(0, 10)}/${randomToken(16)}.${ext}`;
}

export function signedUrl(op: 'put' | 'get', key: string, ttlSec = 300): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const path = op === 'put' ? 'upload' : 'download';
  return `${config.publicBaseUrl}/v1/files/${path}?key=${encodeURIComponent(key)}&exp=${exp}&sig=${sign(op, key, exp)}`;
}

export function checkSignature(op: 'put' | 'get', key: string, exp: string, sig: string) {
  const e = Number(exp);
  if (!key || !Number.isInteger(e) || e < Date.now() / 1000 || !safeEqual(sign(op, key, e), String(sig))) {
    throw new DomainError('FORBIDDEN', 'Invalid or expired link');
  }
  if (!/^[a-z0-9_-]+\/\d{4}-\d{2}-\d{2}\/[A-Za-z0-9_-]+\.(jpg|png|webp)$/.test(key)) throw new DomainError('FORBIDDEN', 'Bad key');
}

function pathFor(key: string) {
  const root = resolve(config.storageDir);
  const p = resolve(join(root, key));
  if (!p.startsWith(root)) throw new DomainError('FORBIDDEN', 'Bad key');
  return p;
}

export async function putObject(key: string, data: Buffer) {
  const p = pathFor(key);
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, data);
}

/** Whether photos can be saved; checked at start so a wrong folder owner shows in the log at once, not on the first upload. */
export async function storageWritable(): Promise<boolean> {
  try { await mkdir(resolve(config.storageDir), { recursive: true }); await access(resolve(config.storageDir), constants.W_OK); return true; } catch { return false; }
}

export async function objectExists(key: string): Promise<boolean> {
  try { await access(pathFor(key)); return true; } catch { return false; }
}

export async function getObject(key: string): Promise<Buffer> {
  try { return await readFile(pathFor(key)); } catch { throw new DomainError('NOT_FOUND', 'File not found'); }
}
