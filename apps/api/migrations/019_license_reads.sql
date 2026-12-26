-- 019: reading the driver's license photo. When a driver picks the photo during registration, the server reads it
-- (Claude, when the owner set ANTHROPIC_API_KEY) and the app fills the form. Each read is kept, so the
-- administration can see what the photo says beside what the driver typed, and so reads can be counted per day.
-- Only additions (one table): the previous version still runs.

CREATE TABLE license_reads (
  id          uuid PRIMARY KEY DEFAULT uuid_v7(),
  user_id     uuid NOT NULL REFERENCES users(id),
  image_key   text NOT NULL,
  ok          boolean NOT NULL,
  result      jsonb,              -- the fields read (null when the read failed)
  error       text,
  model       text NOT NULL,
  ms          int NOT NULL CHECK (ms >= 0),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX license_reads_user ON license_reads (user_id, created_at DESC);
CREATE INDEX license_reads_image ON license_reads (image_key);

GRANT SELECT, INSERT ON license_reads TO tf_app;
