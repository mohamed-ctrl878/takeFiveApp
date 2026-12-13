-- 002: driver companions (photographer, security, trip leader).
-- They share the driver wallet/QR flow, register without a license or vehicle, and earn points only.

-- ── Reward rows: one per companion type, next to the vehicle classes ──
ALTER TABLE vehicle_classes ADD COLUMN member_type text NOT NULL DEFAULT 'driver'
  CHECK (member_type IN ('driver','photographer','security','trip_leader'));
ALTER TABLE vehicle_classes ADD CONSTRAINT vehicle_classes_companion_no_cash
  CHECK (member_type = 'driver' OR reward_cash_minor = 0);
CREATE UNIQUE INDEX vehicle_classes_companion_type ON vehicle_classes (member_type) WHERE member_type <> 'driver';

-- Points start at 0 until the admin sets them. If the admin already uses a code, a suffixed one is stored.
INSERT INTO vehicle_classes (code, name_ar, name_en, reward_points, reward_cash_minor, member_type)
SELECT CASE WHEN EXISTS (SELECT 1 FROM vehicle_classes v WHERE v.code = t.code)
            THEN t.code || '_' || left(replace(gen_random_uuid()::text, '-', ''), 8) ELSE t.code END,
       t.name_ar, t.name_en, 0, 0, t.member_type
FROM (VALUES ('PHOTOGRAPHER','مصور','Photographer','photographer'),
             ('SECURITY','أمن','Security','security'),
             ('TRIP_LEADER','قائد رحلة','Trip leader','trip_leader')) AS t(code, name_ar, name_en, member_type);

-- ── Profiles ──
ALTER TABLE driver_profiles
  ADD COLUMN member_type text NOT NULL DEFAULT 'driver'
    CHECK (member_type IN ('driver','photographer','security','trip_leader')),
  ADD COLUMN id_image_key text,
  ALTER COLUMN license_no_enc DROP NOT NULL,
  ALTER COLUMN license_no_hash DROP NOT NULL,
  ALTER COLUMN plate DROP NOT NULL;
ALTER TABLE driver_profiles ADD CONSTRAINT driver_profiles_required_documents CHECK (
  CASE WHEN member_type = 'driver'
       THEN license_no_enc IS NOT NULL AND license_no_hash IS NOT NULL AND plate IS NOT NULL
       ELSE id_image_key IS NOT NULL END);
