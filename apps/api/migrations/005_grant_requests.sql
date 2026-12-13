-- 005: a cashier may ask to add points or cash to a member by hand. Nothing reaches the wallet until an owner/admin approves.
CREATE TABLE grant_requests (
  id            uuid PRIMARY KEY DEFAULT uuid_v7(),
  client_key    uuid NOT NULL UNIQUE,               -- idempotency: a repeated tap is the same request
  driver_id     uuid NOT NULL REFERENCES users(id),
  requested_by  uuid NOT NULL REFERENCES users(id),
  device_id     uuid REFERENCES scanner_devices(id),
  asset         text NOT NULL CHECK (asset IN ('POINTS','EGP')),
  amount        bigint NOT NULL CHECK (amount > 0),  -- points, or piastres
  reason        text NOT NULL,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  decided_by    uuid REFERENCES users(id),
  decided_at    timestamptz,
  reject_reason text,
  txn_id        uuid REFERENCES ledger_transactions(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT grant_requests_decided CHECK ((status = 'pending') = (decided_by IS NULL)),
  CONSTRAINT grant_requests_paid CHECK ((status = 'approved') = (txn_id IS NOT NULL))
);
CREATE INDEX grant_requests_queue ON grant_requests (status, created_at);
CREATE INDEX grant_requests_requester ON grant_requests (requested_by, created_at DESC);
CREATE TRIGGER grant_requests_touch BEFORE UPDATE ON grant_requests FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
GRANT SELECT, INSERT, UPDATE ON grant_requests TO tf_app;
