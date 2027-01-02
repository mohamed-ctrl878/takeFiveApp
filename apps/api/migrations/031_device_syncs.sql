-- 031: every time a cashier tablet is online (bootstrap), kept for a while. An offline event belongs to the stretch
-- between the tablet's last time online before it and the next one; the tablet's offline limits count that stretch.
-- Before, the stretch started at the last bootstrap only, so a bootstrap just before the upload restarted the count.
CREATE TABLE scanner_device_syncs (
  device_id uuid NOT NULL REFERENCES scanner_devices(id) ON DELETE CASCADE,
  at        timestamptz NOT NULL,
  PRIMARY KEY (device_id, at)
);
INSERT INTO scanner_device_syncs (device_id, at) SELECT id, last_sync_at FROM scanner_devices WHERE last_sync_at IS NOT NULL;
GRANT SELECT, INSERT, DELETE ON scanner_device_syncs TO tf_app;
