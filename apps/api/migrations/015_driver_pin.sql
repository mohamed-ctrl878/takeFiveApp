-- 015: a driver or companion who comes without a phone and without the printed card.
--  • The driver sets a 4-digit PIN in the app. At the gate or the kitchen the cashier finds them by full phone number,
--    sees their name, vehicle and license photo, and the driver types the PIN on the cashier's device.
--  • A correct PIN opens a short "manual identification" for that cashier only; the cashier then works as after a scan.
--  • A forgotten PIN (or a cashier over the administration's daily count) becomes a request: the identification works
--    only after an owner/admin approves it.
--  • Wrong PINs lock the PIN for a while. Every manual identification is audited and notified to the driver.

ALTER TABLE driver_profiles
  ADD COLUMN pin_hash text,
  ADD COLUMN pin_failed int NOT NULL DEFAULT 0 CHECK (pin_failed >= 0),
  ADD COLUMN pin_locked_until timestamptz,
  ADD COLUMN pin_set_at timestamptz;

-- The cashier holds the token (only its hash is kept). Pending ones wait for the administration (expires_at is set on approval).
CREATE TABLE manual_identifications (
  id            uuid PRIMARY KEY DEFAULT uuid_v7(),
  token_hash    text NOT NULL UNIQUE,
  client_key    uuid UNIQUE,
  driver_id     uuid NOT NULL REFERENCES users(id),
  scanner_id    uuid NOT NULL REFERENCES users(id),
  device_id     uuid,
  method        text NOT NULL CHECK (method IN ('pin','approval')),
  status        text NOT NULL CHECK (status IN ('active','pending','rejected')),
  reason        text,
  decided_by    uuid REFERENCES users(id),
  decided_at    timestamptz,
  reject_reason text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz,
  CONSTRAINT manual_identifications_active CHECK (status <> 'active' OR expires_at IS NOT NULL),
  CONSTRAINT manual_identifications_reason CHECK (method <> 'approval' OR reason IS NOT NULL)
);
CREATE INDEX manual_identifications_scanner ON manual_identifications (scanner_id, created_at);
CREATE INDEX manual_identifications_pending ON manual_identifications (created_at) WHERE status = 'pending';
CREATE TRIGGER manual_identifications_live AFTER INSERT OR UPDATE ON manual_identifications FOR EACH ROW EXECUTE FUNCTION notify_change();
GRANT SELECT, INSERT, UPDATE ON manual_identifications TO tf_app;

-- How the person was identified, when not by phone QR or card: shown as «يدوي» in reports.
ALTER TABLE visits ADD COLUMN manual_id uuid REFERENCES manual_identifications(id);
ALTER TABLE orders ADD COLUMN manual_id uuid REFERENCES manual_identifications(id);

-- A reason list for identification requests (forgotten PIN).
ALTER TABLE reason_options DROP CONSTRAINT reason_options_context_check;
ALTER TABLE reason_options ADD CONSTRAINT reason_options_context_check CHECK (context IN ('food_extra','reward_extra','grant','identify'));
INSERT INTO reason_options (context, label_ar, sort) VALUES
  ('identify', 'نسي الرقم السري', 1), ('identify', 'لم يضع رقماً سرياً بعد', 2), ('identify', 'الرقم السري مقفول', 3);
