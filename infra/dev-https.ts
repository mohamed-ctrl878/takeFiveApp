import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Trusted dev certificate (mkcert) if present in infra/certs, otherwise undefined and the apps fall back to a
 * self-signed certificate (@vitejs/plugin-basic-ssl). HTTPS is required on phones: WebCrypto (driver signing key),
 * the camera and service workers only work on secure origins.
 */
export function devCerts(): { cert: Buffer; key: Buffer } | undefined {
  const dir = fileURLToPath(new URL('./certs/', import.meta.url));
  const cert = dir + 'dev.pem', key = dir + 'dev-key.pem';
  return existsSync(cert) && existsSync(key) ? { cert: readFileSync(cert), key: readFileSync(key) } : undefined;
}
