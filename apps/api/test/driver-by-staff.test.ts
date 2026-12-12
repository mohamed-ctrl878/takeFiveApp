import { beforeEach, describe, expect, it } from 'vitest';
import { generateDeviceKeyPair } from '@tf/qr-protocol';
import { api, bearer, makeAdmin, makeVehicleClass, owner, resetDb } from './helpers.js';

describe('driver registered by staff', () => {
  beforeEach(() => resetDb());

  it('staff registers and approves; the driver signs in and the first phone is active at once', async () => {
    const admin = await makeAdmin();
    const vc = await makeVehicleClass(admin.token);
    const r = await api().post('/v1/admin/drivers').set(bearer(admin.token))
      .send({ phone: '01012345678', name: 'سائق من الكاونتر', license_no: 'LIC-9001', plate: 'ن ص 123', vehicle_class_id: vc });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.phone).toBe('+201012345678');

    const dup = await api().post('/v1/admin/drivers').set(bearer(admin.token))
      .send({ phone: '+201012345678', name: 'مكرر', license_no: 'LIC-9002', plate: 'ن ص 999', vehicle_class_id: vc });
    expect(dup.status).toBe(409);

    // driver logs in on their own phone
    const o = await api().post('/v1/auth/otp/request').send({ phone: '01012345678' });
    const v = await api().post('/v1/auth/otp/verify').send({ phone: '01012345678', code: o.body.dev_code });
    expect(v.status).toBe(200);
    expect(v.body.registration_required).toBe(false);
    expect(v.body.verification_status).toBe('approved');

    // first phone: no extra OTP, active immediately
    const k1 = await generateDeviceKeyPair();
    const d1 = await api().post('/v1/driver/devices').set(bearer(v.body.access_token)).send({ kid: 'kfirstphone1', public_jwk: k1.publicJwk });
    expect(d1.status).toBe(201);
    expect(d1.body.status).toBe('active');

    // a second phone still needs OTP + admin approval
    const k2 = await generateDeviceKeyPair();
    const d2 = await api().post('/v1/driver/devices').set(bearer(v.body.access_token)).send({ kid: 'ksecondphone', public_jwk: k2.publicJwk });
    expect(d2.status).toBe(400);

    const audit = await owner.query(`SELECT action FROM audit_logs WHERE action LIKE 'driver%' ORDER BY id`);
    expect(audit.rows.map((x) => x.action)).toEqual(['driver.register_by_staff', 'driver.approve', 'driver_device.first_activate']);
  });

  it('can register without approving (pending review)', async () => {
    const admin = await makeAdmin();
    const vc = await makeVehicleClass(admin.token);
    const r = await api().post('/v1/admin/drivers').set(bearer(admin.token))
      .send({ phone: '01099999999', name: 'سائق للمراجعة', license_no: 'LIC-7001', plate: 'ع ب 77', vehicle_class_id: vc, approve: false });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const p = await owner.query(`SELECT verification_status FROM driver_profiles WHERE user_id = $1`, [r.body.id]);
    expect(p.rows[0].verification_status).toBe('pending');
  });
});
