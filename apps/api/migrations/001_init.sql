-- 001: initial schema. Single-rest deployment (no tenancy, no subscriptions).
-- Run as the owner role. The runtime role tf_app gets least-privilege grants at the end.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- UUID v7 (time-ordered) for PostgreSQL 16.
CREATE OR REPLACE FUNCTION uuid_v7() RETURNS uuid AS $$
  SELECT encode(
    set_bit(set_bit(
      overlay(uuid_send(gen_random_uuid())
              PLACING substring(int8send(floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3)
              FROM 1 FOR 6),
      52, 1), 53, 1), 'hex')::uuid;
$$ LANGUAGE sql VOLATILE;

CREATE OR REPLACE FUNCTION touch_updated_at() RETURNS trigger AS $$
BEGIN NEW.updated_at := now(); RETURN NEW; END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION reject_mutation() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'table % is append-only', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege'; END;
$$ LANGUAGE plpgsql;

-- ───────────────────────── Rest configuration (singleton) ─────────────────────────
CREATE TABLE rest_settings (
  id         smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  name       text NOT NULL DEFAULT 'الاستراحة',
  timezone   text NOT NULL DEFAULT 'Africa/Cairo',
  settings   jsonb NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO rest_settings (id) VALUES (1);

-- ───────────────────────── Identity ─────────────────────────
CREATE TABLE users (
  id              uuid PRIMARY KEY DEFAULT uuid_v7(),
  role            text NOT NULL CHECK (role IN ('owner','admin','scanner','driver')),
  phone           text UNIQUE,
  email           text UNIQUE,
  name            text NOT NULL,
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('pending','active','suspended','closed')),
  locale          text NOT NULL DEFAULT 'ar',
  password_hash   text,
  totp_secret_enc text,
  totp_enabled    boolean NOT NULL DEFAULT false,
  failed_logins   int NOT NULL DEFAULT 0,
  locked_until    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (role <> 'driver' OR phone IS NOT NULL)
);
CREATE TRIGGER users_touch BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- History of status changes; validates offline events "as of" their time (doc 06 §7).
CREATE TABLE user_status_events (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users(id),
  status     text NOT NULL,
  at         timestamptz NOT NULL DEFAULT now(),
  by_user_id uuid REFERENCES users(id),
  reason     text
);
CREATE INDEX user_status_events_user_at ON user_status_events (user_id, at);

CREATE TABLE otp_codes (
  id          uuid PRIMARY KEY DEFAULT uuid_v7(),
  phone       text NOT NULL,
  purpose     text NOT NULL CHECK (purpose IN ('login','withdrawal','device')),
  code_hash   text NOT NULL,
  attempts    int NOT NULL DEFAULT 0,
  expires_at  timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX otp_codes_phone ON otp_codes (phone, purpose, created_at DESC);

CREATE TABLE refresh_tokens (
  id          uuid PRIMARY KEY DEFAULT uuid_v7(),
  user_id     uuid NOT NULL REFERENCES users(id),
  family_id   uuid NOT NULL,
  token_hash  text NOT NULL UNIQUE,
  device_id   uuid,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  revoked_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX refresh_tokens_family ON refresh_tokens (family_id);

-- Driver phone keys (QR signing).
CREATE TABLE driver_devices (
  id            uuid PRIMARY KEY DEFAULT uuid_v7(),
  user_id       uuid NOT NULL REFERENCES users(id),
  kid           text NOT NULL UNIQUE,
  public_jwk    jsonb NOT NULL,
  alg           text NOT NULL DEFAULT 'ES256',
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','revoked')),
  registered_at timestamptz NOT NULL DEFAULT now(),
  approved_at   timestamptz,
  approved_by   uuid REFERENCES users(id),
  revoked_at    timestamptz,
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX driver_devices_user ON driver_devices (user_id);
CREATE TRIGGER driver_devices_touch BEFORE UPDATE ON driver_devices FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- Staff devices registered by the admin; staff login is bound to one (doc 05 §2).
CREATE TABLE scanner_devices (
  id                  uuid PRIMARY KEY DEFAULT uuid_v7(),
  name                text NOT NULL,
  secret_hash         text NOT NULL,
  status              text NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  last_seen_at        timestamptz,
  last_sync_at        timestamptz,
  offline_valid_until timestamptz,
  revoked_at          timestamptz,
  created_by          uuid REFERENCES users(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER scanner_devices_touch BEFORE UPDATE ON scanner_devices FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- Which staff may use which device (FR-4).
CREATE TABLE staff_device_bindings (
  user_id   uuid NOT NULL REFERENCES users(id),
  device_id uuid NOT NULL REFERENCES scanner_devices(id),
  PRIMARY KEY (user_id, device_id)
);

-- ───────────────────────── Configuration ─────────────────────────
CREATE TABLE vehicle_classes (
  id                uuid PRIMARY KEY DEFAULT uuid_v7(),
  code              text NOT NULL UNIQUE,
  name_ar           text NOT NULL,
  name_en           text,
  reward_points     int NOT NULL CHECK (reward_points >= 0),
  reward_cash_minor bigint NOT NULL CHECK (reward_cash_minor >= 0),
  active            boolean NOT NULL DEFAULT true,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER vehicle_classes_touch BEFORE UPDATE ON vehicle_classes FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- Every change to the reward table creates a version snapshot; offline events cite it (doc 06 §3).
CREATE TABLE rules_versions (
  version    int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  snapshot   jsonb NOT NULL,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE catalog_items (
  id               uuid PRIMARY KEY DEFAULT uuid_v7(),
  name_ar          text NOT NULL,
  name_en          text,
  category         text NOT NULL DEFAULT 'general',
  price_points     int CHECK (price_points > 0),
  price_cash_minor bigint CHECK (price_cash_minor > 0),
  active           boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (price_points IS NOT NULL OR price_cash_minor IS NOT NULL)
);
CREATE TRIGGER catalog_items_touch BEFORE UPDATE ON catalog_items FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE driver_profiles (
  user_id             uuid PRIMARY KEY REFERENCES users(id),
  license_no_enc      text NOT NULL,
  license_no_hash     text NOT NULL UNIQUE,
  national_id_enc     text,
  national_id_hash    text UNIQUE,
  license_image_key   text,
  plate               text NOT NULL UNIQUE,
  vehicle_class_id    uuid NOT NULL REFERENCES vehicle_classes(id),
  verification_status text NOT NULL DEFAULT 'pending'
                      CHECK (verification_status IN ('pending','approved','rejected','suspended')),
  verified_by         uuid REFERENCES users(id),
  verified_at         timestamptz,
  reject_reason       text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX driver_profiles_status ON driver_profiles (verification_status);
CREATE TRIGGER driver_profiles_touch BEFORE UPDATE ON driver_profiles FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- ───────────────────────── Ledger ─────────────────────────
CREATE TABLE wallets (
  id         uuid PRIMARY KEY DEFAULT uuid_v7(),
  user_id    uuid REFERENCES users(id),            -- NULL for system wallets
  kind       text NOT NULL CHECK (kind IN ('driver','system')),
  code       text NOT NULL,                         -- POINTS, EGP, ISSUANCE_POINTS, ...
  asset      text NOT NULL CHECK (asset IN ('POINTS','EGP')),
  balance    bigint,                                -- NULL for system wallets (no hot row)
  version    bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'driver' AND user_id IS NOT NULL AND balance IS NOT NULL AND balance >= 0)
      OR (kind = 'system' AND user_id IS NULL AND balance IS NULL))
);
CREATE UNIQUE INDEX wallets_user_code ON wallets (user_id, code) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX wallets_system_code ON wallets (code) WHERE user_id IS NULL;

INSERT INTO wallets (kind, code, asset) VALUES
  ('system','ISSUANCE_POINTS','POINTS'), ('system','ISSUANCE_EGP','EGP'),
  ('system','SALES_POINTS','POINTS'),    ('system','SALES_EGP','EGP'),
  ('system','WITHDRAWAL_HOLD_EGP','EGP'),('system','PAYOUTS_EGP','EGP'),
  ('system','ADJUSTMENTS_POINTS','POINTS'),('system','ADJUSTMENTS_EGP','EGP'),
  ('system','WRITE_OFFS_POINTS','POINTS'),('system','WRITE_OFFS_EGP','EGP');

CREATE TABLE ledger_transactions (
  id              uuid PRIMARY KEY DEFAULT uuid_v7(),
  kind            text NOT NULL CHECK (kind IN ('GRANT','PURCHASE','WITHDRAW_HOLD','WITHDRAW_PAID','WITHDRAW_RELEASE','ADJUSTMENT')),
  idempotency_key text NOT NULL UNIQUE,
  actor_id        uuid REFERENCES users(id),
  device_id       uuid,
  source_type     text,
  source_id       uuid,
  occurred_at     timestamptz NOT NULL,
  recorded_at     timestamptz NOT NULL DEFAULT now(),
  meta            jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX ledger_transactions_recorded ON ledger_transactions (recorded_at);

CREATE TABLE ledger_entries (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  txn_id     uuid NOT NULL REFERENCES ledger_transactions(id),
  wallet_id  uuid NOT NULL REFERENCES wallets(id),
  asset      text NOT NULL CHECK (asset IN ('POINTS','EGP')),
  amount     bigint NOT NULL CHECK (amount <> 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ledger_entries_wallet ON ledger_entries (wallet_id, id);
CREATE INDEX ledger_entries_txn ON ledger_entries (txn_id);
CREATE INDEX ledger_entries_time ON ledger_entries (created_at);

-- Legs of a transaction must sum to zero per asset, and the entry asset must match the wallet.
CREATE OR REPLACE FUNCTION ledger_check_balanced() RETURNS trigger AS $$
DECLARE bad record;
BEGIN
  SELECT e.asset, SUM(e.amount) AS s INTO bad
    FROM ledger_entries e WHERE e.txn_id = NEW.txn_id
   GROUP BY e.asset HAVING SUM(e.amount) <> 0 LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'ledger transaction % unbalanced for asset % (sum %)', NEW.txn_id, bad.asset, bad.s
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER ledger_entries_balanced
  AFTER INSERT ON ledger_entries DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger_check_balanced();

CREATE OR REPLACE FUNCTION ledger_check_asset() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM wallets w WHERE w.id = NEW.wallet_id AND w.asset = NEW.asset) THEN
    RAISE EXCEPTION 'entry asset % does not match wallet %', NEW.asset, NEW.wallet_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER ledger_entries_asset BEFORE INSERT ON ledger_entries FOR EACH ROW EXECUTE FUNCTION ledger_check_asset();

CREATE TRIGGER ledger_entries_append_only BEFORE UPDATE OR DELETE ON ledger_entries FOR EACH ROW EXECUTE FUNCTION reject_mutation();
CREATE TRIGGER ledger_transactions_append_only BEFORE UPDATE OR DELETE ON ledger_transactions FOR EACH ROW EXECUTE FUNCTION reject_mutation();

-- ───────────────────────── Business records ─────────────────────────
CREATE TABLE visits (
  id               uuid PRIMARY KEY DEFAULT uuid_v7(),
  driver_id        uuid NOT NULL REFERENCES users(id),
  scanner_id       uuid NOT NULL REFERENCES users(id),
  device_id        uuid REFERENCES scanner_devices(id),
  vehicle_class_id uuid NOT NULL REFERENCES vehicle_classes(id),
  outcome          text NOT NULL CHECK (outcome IN ('NONE','POINTS','POINTS_AND_CASH')),
  has_passengers   boolean NOT NULL,
  points           int NOT NULL DEFAULT 0,
  cash_minor       bigint NOT NULL DEFAULT 0,
  rules_version    int,
  source           text NOT NULL DEFAULT 'online' CHECK (source IN ('online','offline','admin')),
  occurred_at      timestamptz NOT NULL,
  client_event_id  uuid NOT NULL UNIQUE,
  txn_id           uuid REFERENCES ledger_transactions(id),
  evidence_key     text,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX visits_driver_time ON visits (driver_id, occurred_at DESC) WHERE txn_id IS NOT NULL;
CREATE INDEX visits_scanner_time ON visits (scanner_id, occurred_at);

CREATE TABLE orders (
  id               uuid PRIMARY KEY DEFAULT uuid_v7(),
  driver_id        uuid NOT NULL REFERENCES users(id),
  scanner_id       uuid NOT NULL REFERENCES users(id),
  device_id        uuid REFERENCES scanner_devices(id),
  pay_asset        text NOT NULL CHECK (pay_asset IN ('POINTS','EGP')),
  total            bigint NOT NULL CHECK (total > 0),
  status           text NOT NULL CHECK (status IN ('pending_confirmation','paid','expired','cancelled')),
  source           text NOT NULL DEFAULT 'online' CHECK (source IN ('online','offline','admin')),
  client_event_id  uuid NOT NULL UNIQUE,
  expires_at       timestamptz,
  confirmed_at     timestamptz,
  confirmation_kid text,
  confirmation_sig text,
  txn_id           uuid REFERENCES ledger_transactions(id),
  occurred_at      timestamptz NOT NULL DEFAULT now(),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX orders_driver_time ON orders (driver_id, created_at DESC);
CREATE INDEX orders_pending ON orders (expires_at) WHERE status = 'pending_confirmation';
CREATE TRIGGER orders_touch BEFORE UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE order_items (
  order_id      uuid NOT NULL REFERENCES orders(id),
  item_id       uuid NOT NULL REFERENCES catalog_items(id),
  name_snapshot text NOT NULL,
  qty           int NOT NULL CHECK (qty > 0),
  unit_price    bigint NOT NULL,
  line_total    bigint NOT NULL,
  PRIMARY KEY (order_id, item_id)
);

CREATE TABLE withdrawals (
  id                uuid PRIMARY KEY DEFAULT uuid_v7(),
  driver_id         uuid NOT NULL REFERENCES users(id),
  amount_minor      bigint NOT NULL CHECK (amount_minor > 0),
  method            text NOT NULL,
  destination_enc   text NOT NULL,
  destination_hash  text NOT NULL,
  new_destination   boolean NOT NULL DEFAULT false,  -- first use of this destination (doc 05 T14)
  status            text NOT NULL CHECK (status IN ('pending','approved','paid','rejected','cancelled')),
  hold_txn_id       uuid NOT NULL REFERENCES ledger_transactions(id),
  final_txn_id      uuid REFERENCES ledger_transactions(id),
  processed_by      uuid REFERENCES users(id),
  paid_reference    text,
  reject_reason     text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  approved_at       timestamptz,
  paid_at           timestamptz,
  closed_at         timestamptz,
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX withdrawals_queue ON withdrawals (status, created_at);
CREATE INDEX withdrawals_driver ON withdrawals (driver_id, created_at DESC);
CREATE TRIGGER withdrawals_touch BEFORE UPDATE ON withdrawals FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE flagged_events (
  id              uuid PRIMARY KEY DEFAULT uuid_v7(),
  client_event_id uuid NOT NULL UNIQUE,
  type            text NOT NULL CHECK (type IN ('REWARD','PURCHASE')),
  reason_code     text NOT NULL,
  reason_detail   text,
  payload         jsonb NOT NULL,
  device_id       uuid REFERENCES scanner_devices(id),
  scanner_id      uuid REFERENCES users(id),
  driver_id       uuid REFERENCES users(id),
  occurred_at     timestamptz NOT NULL,
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open','approved','rejected','written_off')),
  resolution_note text,
  resolved_by     uuid REFERENCES users(id),
  resolved_at     timestamptz,
  txn_id          uuid REFERENCES ledger_transactions(id),
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX flagged_events_status ON flagged_events (status, created_at);

-- Server-side QR replay cache: one (driver, nonce) per purpose (doc 05 §4.3 step 6).
CREATE TABLE qr_nonce_uses (
  driver_id       uuid NOT NULL REFERENCES users(id),
  nonce           text NOT NULL,
  purpose         text NOT NULL CHECK (purpose IN ('REWARD','PURCHASE')),
  client_event_id uuid NOT NULL,
  used_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (driver_id, nonce, purpose)
);
CREATE INDEX qr_nonce_uses_used_at ON qr_nonce_uses (used_at);

-- ───────────────────────── Audit, outbox, notifications, alerts ─────────────────────────
CREATE TABLE audit_logs (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_id    uuid,
  actor_role  text,
  action      text NOT NULL,
  entity_type text NOT NULL,
  entity_id   text,
  diff        jsonb NOT NULL DEFAULT '{}',
  ip          text,
  device_id   uuid,
  request_id  text,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_at ON audit_logs (at DESC);
CREATE INDEX audit_logs_entity ON audit_logs (entity_type, entity_id);
CREATE TRIGGER audit_logs_append_only BEFORE UPDATE OR DELETE ON audit_logs FOR EACH ROW EXECUTE FUNCTION reject_mutation();

CREATE TABLE outbox_events (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  topic        text NOT NULL,
  payload      jsonb NOT NULL,
  attempts     int NOT NULL DEFAULT 0,
  last_error   text,
  available_at timestamptz NOT NULL DEFAULT now(),
  created_at   timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);
CREATE INDEX outbox_pending ON outbox_events (available_at) WHERE processed_at IS NULL;

CREATE TABLE notifications (
  id         uuid PRIMARY KEY DEFAULT uuid_v7(),
  user_id    uuid NOT NULL REFERENCES users(id),
  kind       text NOT NULL,
  title      text NOT NULL,
  body       text NOT NULL,
  data       jsonb NOT NULL DEFAULT '{}',
  read_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_user ON notifications (user_id, created_at DESC);

CREATE TABLE push_subscriptions (
  id         uuid PRIMARY KEY DEFAULT uuid_v7(),
  user_id    uuid NOT NULL REFERENCES users(id),
  endpoint   text NOT NULL UNIQUE,
  keys       jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE anomaly_alerts (
  id           uuid PRIMARY KEY DEFAULT uuid_v7(),
  rule         text NOT NULL,
  subject_type text NOT NULL,
  subject_id   uuid,
  window_key   text NOT NULL,
  details      jsonb NOT NULL DEFAULT '{}',
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open','acknowledged','dismissed')),
  handled_by   uuid REFERENCES users(id),
  handled_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (rule, subject_type, subject_id, window_key)
);

CREATE TABLE daily_summary (
  day                date PRIMARY KEY,
  issued_points      bigint NOT NULL DEFAULT 0,
  issued_cash_minor  bigint NOT NULL DEFAULT 0,
  spent_points       bigint NOT NULL DEFAULT 0,
  spent_cash_minor   bigint NOT NULL DEFAULT 0,
  paid_out_minor     bigint NOT NULL DEFAULT 0,
  visits             int NOT NULL DEFAULT 0,
  orders             int NOT NULL DEFAULT 0,
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE reconciliation_runs (
  id         uuid PRIMARY KEY DEFAULT uuid_v7(),
  ok         boolean NOT NULL,
  violations jsonb NOT NULL DEFAULT '[]',
  ran_at     timestamptz NOT NULL DEFAULT now()
);

-- ───────────────────────── Runtime role grants (least privilege) ─────────────────────────
GRANT USAGE ON SCHEMA public TO tf_app;
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO tf_app;
REVOKE UPDATE ON ledger_transactions, ledger_entries, audit_logs, user_status_events, rules_versions FROM tf_app;
GRANT DELETE ON otp_codes, push_subscriptions, staff_device_bindings, qr_nonce_uses TO tf_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO tf_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO tf_app;
