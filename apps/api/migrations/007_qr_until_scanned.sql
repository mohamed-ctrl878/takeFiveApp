-- 007: a driver's QR stays the same until it is scanned or one hour passes.
-- First scan wins: the cashier who scanned may finish that visit, nobody else can use the code again.
CREATE TABLE qr_scans (
  driver_id  uuid NOT NULL REFERENCES users(id),
  nonce      text NOT NULL,
  scanner_id uuid NOT NULL REFERENCES users(id),
  scanned_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (driver_id, nonce)
);
CREATE INDEX qr_scans_scanned_at ON qr_scans (scanned_at);
GRANT SELECT, INSERT, DELETE ON qr_scans TO tf_app;

UPDATE rest_settings SET settings = jsonb_set(settings, '{qrWindowSec}', '3600') WHERE settings ? 'qrWindowSec';
