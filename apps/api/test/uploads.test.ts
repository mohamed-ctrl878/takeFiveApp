import { beforeEach, describe, expect, it } from 'vitest';
import { api, bearer, otp, resetDb } from './helpers.js';

const JPG = (size = 0) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(size)]);
let seq = 0;

async function driverToken() {
  const phone = `+20123${String(Date.now()).slice(-5)}${String(++seq).padStart(3, '0')}`;
  const v = await api().post('/v1/auth/otp/verify').send({ phone, code: await otp(phone, 'login') });
  return v.body.access_token as string;
}
async function licenseUrl(token: string) {
  const u = await api().post('/v1/driver/uploads/license').set(bearer(token)).send({ content_type: 'image/jpeg' });
  expect(u.status).toBe(200);
  return u.body as { key: string; upload_url: string };
}

describe('photo uploads never answer with a server error', () => {
  beforeEach(() => resetDb());

  it('a driver uploads the license photo and registers with it', async () => {
    const t = await driverToken();
    const u = await licenseUrl(t);
    expect((await api().put(u.upload_url).set('Content-Type', 'image/jpeg').send(JPG(300_000))).status).toBe(201);
    const r = await api().post('/v1/driver/register').set(bearer(t)).send({
      member_type: 'driver', name: 'سائق', license_no: `L${Date.now()}`, plate: `ق ${++seq}`, license_image_key: u.key,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
  });

  it('a photo over 10 MB is refused with FILE_TOO_LARGE (413), not INTERNAL', async () => {
    const u = await licenseUrl(await driverToken());
    const r = await api().put(u.upload_url).set('Content-Type', 'image/jpeg').send(JPG(11 * 1024 * 1024));
    expect(r.status).toBe(413);
    expect(r.body.code).toBe('FILE_TOO_LARGE');
  });

  it('an unsupported content encoding is 415 and a body that is not an image is 400', async () => {
    const u = await licenseUrl(await driverToken());
    const enc = await api().put(u.upload_url).set('Content-Type', 'image/jpeg').set('Content-Encoding', 'br').send(JPG());
    expect(enc.status).toBe(415);
    expect(enc.body.code).toBe('UNSUPPORTED_MEDIA');
    const txt = await api().put(u.upload_url).set('Content-Type', 'image/jpeg').send(Buffer.from('hello'));
    expect(txt.status).toBe(400);
  });

  it('a JSON body over the limit is 413 too', async () => {
    const r = await api().post('/v1/auth/otp/request').set('Content-Type', 'application/json').send(JSON.stringify({ phone: 'x'.repeat(2 * 1024 * 1024) }));
    expect(r.status).toBe(413);
    expect(r.body.code).toBe('FILE_TOO_LARGE');
  });

  it('a forged or expired link is 403, not 500', async () => {
    const r = await api().put('/v1/files/upload?key=license/2026-01-01/x.jpg&exp=1&sig=bad').set('Content-Type', 'image/jpeg').send(JPG());
    expect(r.status).toBe(403);
  });
});
