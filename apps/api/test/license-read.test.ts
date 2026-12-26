import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clean, sameName, setLicenseReader, type LicenseFields, type LicenseReader } from '../src/lib/license-reader.js';
import { LICENSE_READS_PER_DAY } from '../src/services/license-reads.js';
import { api, bearer, makeAdmin, owner, resetDb } from './helpers.js';

const JPG = (size = 200) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(size)]);
const READ: LicenseFields = { readable: true, name: 'محمد أحمد علي', license_no: 'RL-204816', national_id: '29001011234567', expiry_date: '2030-06-30' };

let seq = 0;
/** A person who just signed in with a code (not registered yet), like on the registration screen. */
async function newcomer() {
  const phone = `+20112${String(Date.now()).slice(-5)}${String(++seq).padStart(3, '0')}`;
  const o = await api().post('/v1/auth/otp/request').send({ phone });
  const v = await api().post('/v1/auth/otp/verify').send({ phone, code: o.body.dev_code });
  return { token: v.body.access_token as string, id: v.body.user.id as string };
}
async function upload(token: string, body = JPG()) {
  const u = (await api().post('/v1/driver/uploads/license').set(bearer(token)).send({ content_type: 'image/jpeg' })).body;
  await api().put(u.upload_url).set('Content-Type', 'image/jpeg').send(body).expect(201);
  return u.key as string;
}
const read = (token: string, key: string) => api().post('/v1/driver/license/read').set(bearer(token)).send({ key });

describe('reading the license photo to fill the registration', () => {
  let seen: { size: number; type: string }[];
  const reader = (fields: LicenseFields = READ): LicenseReader => async (image, type) => { seen.push({ size: image.length, type }); return fields; };
  beforeEach(async () => { await resetDb(); seen = []; setLicenseReader(reader()); });
  afterEach(() => setLicenseReader(undefined));

  it('reads the uploaded photo and returns the fields; each read is kept', async () => {
    const me = await newcomer();
    const key = await upload(me.token);
    const r = await read(me.token, key);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ ...READ, read_id: expect.any(String) });
    expect(seen).toEqual([{ size: 204, type: 'image/jpeg' }]);
    const row = (await owner.query(`SELECT user_id, image_key, ok, result FROM license_reads`)).rows[0];
    expect(row).toMatchObject({ user_id: me.id, image_key: key, ok: true, result: READ });
  });

  it('turned off: says so, and nothing is read', async () => {
    setLicenseReader(null);
    const me = await newcomer();
    expect((await read(me.token, await upload(me.token))).body).toMatchObject({ code: 'FEATURE_OFF' });
    expect((await read(me.token, await upload(me.token))).status).toBe(404);
    expect(seen).toHaveLength(0);
  });

  it('only a license photo key that exists; signed in only', async () => {
    const me = await newcomer();
    expect((await read(me.token, '../etc/passwd')).status).toBe(400);
    expect((await read(me.token, 'id-card/2026-01-01/abc.jpg')).status).toBe(400);
    expect((await read(me.token, 'license/2026-01-01/doesnotexist.jpg')).body.code).toBe('NOT_FOUND');
    expect((await api().post('/v1/driver/license/read').send({ key: 'license/2026-01-01/x.jpg' })).status).toBe(401);
    expect(seen).toHaveLength(0);
  });

  it('a failed read is kept and answers READ_FAILED, so the driver types the details', async () => {
    setLicenseReader(async () => { throw new Error('model timeout'); });
    const me = await newcomer();
    const r = await read(me.token, await upload(me.token));
    expect(r.status).toBe(502);
    expect(r.body.code).toBe('READ_FAILED');
    expect((await owner.query(`SELECT ok, error FROM license_reads`)).rows[0]).toEqual({ ok: false, error: 'model timeout' });
  });

  it(`at most ${LICENSE_READS_PER_DAY} reads a day per person; others are not affected`, async () => {
    const me = await newcomer();
    const key = await upload(me.token);
    for (let i = 0; i < LICENSE_READS_PER_DAY; i++) expect((await read(me.token, key)).status).toBe(200);
    expect((await read(me.token, key)).body).toMatchObject({ code: 'LIMIT_EXCEEDED', limit: LICENSE_READS_PER_DAY });
    const other = await newcomer();
    expect((await read(other.token, await upload(other.token))).status).toBe(200);
  });

  it('the administration sees what the photo says beside what the driver typed: matches, differences, expiry', async () => {
    const boss = await makeAdmin();
    const detail = async (id: string) => (await api().get(`/v1/admin/drivers/${id}`).set(bearer(boss.token))).body;
    const register = (token: string, key: string, b: object) => api().post('/v1/driver/register').set(bearer(token))
      .send({ member_type: 'driver', plate: `ق ر ${++seq}`, license_image_key: key, ...b }).expect(201);

    const good = await newcomer();
    const k1 = await upload(good.token);
    await read(good.token, k1);
    // Written a little differently (hamza, spaces, Arabic digits): still the same.
    await register(good.token, k1, { name: 'محمد احمد  علي', license_no: 'rl ٢٠٤٨١٦', national_id: '29001011234567' });
    expect((await detail(good.id)).license_read).toMatchObject({
      ...READ, matches: { name: true, license_no: true, national_id: true }, expired: false, read_at: expect.any(String),
    });

    setLicenseReader(reader({ ...READ, expiry_date: '2020-01-31' }));
    const odd = await newcomer();
    const k2 = await upload(odd.token);
    await read(odd.token, k2);
    await register(odd.token, k2, { name: 'شخص آخر تماماً', license_no: 'RL-999999' });
    expect((await detail(odd.id)).license_read).toMatchObject({ matches: { name: false, license_no: false, national_id: null }, expired: true });

    const none = await newcomer();
    await register(none.token, await upload(none.token), { name: 'بدون قراءة', license_no: 'LIC-1234' });
    expect((await detail(none.id)).license_read).toBeNull();
  });
});

describe('license reader helpers', () => {
  it('keeps only usable values', () => {
    expect(clean({ readable: true, name: '  علي  ', license_no: '', national_id: '٢٩٠ 0101-1234567', expiry_date: '2030-02-31x' }))
      .toEqual({ readable: true, name: 'علي', license_no: null, national_id: '29001011234567', expiry_date: null });
    expect(clean({ readable: true, name: 'x', license_no: 'A1', national_id: '2900-1011-234567', expiry_date: '2031-01-15' }))
      .toEqual({ readable: true, name: 'x', license_no: 'A1', national_id: '29001011234567', expiry_date: '2031-01-15' });
    expect(clean({ readable: false, name: 'علي', national_id: '29001011234567' })).toEqual({ readable: false, name: null, license_no: null, national_id: null, expiry_date: null });
  });
  it('compares Arabic names loosely', () => {
    expect(sameName('أحمد محمود', 'احمد  محمود')).toBe(true);
    expect(sameName('فاطمة علي', 'فاطمه علي')).toBe(true);
    expect(sameName('محمد أحمد علي حسن', 'محمد أحمد علي')).toBe(true);
    expect(sameName('محمد أحمد', 'محمود سعيد')).toBe(false);
  });
});
