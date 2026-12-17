-- 013: separate food and drinks counters, and cashiers' reports of what they receive.
--  • The kitchen station splits into 'food' and 'drinks'. Each food kind belongs to one of them; a cashier hands out only
--    the kinds of their own counter. Existing kitchen cashiers become 'food' (the administration moves whoever serves drinks).
--  • Gate cashiers report the cash they receive from (or hand back to) the administration; kitchen cashiers report the
--    materials they receive (tea, sugar, water...) and count what is left. The administration approves or rejects each report.
--    Reports are never edited or deleted: a mistake is rejected (with a reason) and reported again.

ALTER TABLE users DROP CONSTRAINT users_station_check;
UPDATE users SET station = 'food' WHERE station = 'kitchen';
ALTER TABLE users ADD CONSTRAINT users_station_check CHECK (station IN ('gate','food','drinks'));

ALTER TABLE food_kinds ADD COLUMN station text NOT NULL DEFAULT 'food' CHECK (station IN ('food','drinks'));
UPDATE food_kinds SET station = 'drinks' WHERE code IN ('WATER','HOT');

-- Materials a counter receives. Weighed ones are kept in kilograms (3 decimals = grams), counted ones in whole pieces.
CREATE TABLE stock_materials (
  id           uuid PRIMARY KEY DEFAULT uuid_v7(),
  name_ar      text NOT NULL,
  station      text NOT NULL CHECK (station IN ('food','drinks')),
  measure      text NOT NULL CHECK (measure IN ('weight','count')),
  -- The word shown after a counted quantity: «عبوة», «كيس», «رغيف»... (weight is always كجم).
  unit_ar      text NOT NULL DEFAULT 'قطعة',
  -- Optional: the food kind this material is used for, to compare use with what was handed out.
  food_kind_id uuid REFERENCES food_kinds(id),
  sort         int NOT NULL DEFAULT 0,
  active       boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (station, name_ar)
);
CREATE TRIGGER stock_materials_touch BEFORE UPDATE ON stock_materials FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE staff_reports (
  id            uuid PRIMARY KEY DEFAULT uuid_v7(),
  ref           bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  client_key    uuid NOT NULL UNIQUE,
  -- cash_in: received from the administration · cash_out: handed back to it · stock_in: materials received · stock_count: what is left
  kind          text NOT NULL CHECK (kind IN ('cash_in','cash_out','stock_in','stock_count')),
  scanner_id    uuid NOT NULL REFERENCES users(id),
  device_id     uuid REFERENCES scanner_devices(id),
  station       text NOT NULL CHECK (station IN ('gate','food','drinks')),
  amount_minor  bigint CHECK (amount_minor > 0),
  note          text,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  decided_by    uuid REFERENCES users(id),
  decided_at    timestamptz,
  decision_note text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind IN ('cash_in','cash_out')) = (amount_minor IS NOT NULL)),
  CHECK ((kind IN ('cash_in','cash_out')) = (station = 'gate')),
  CHECK (status = 'pending' OR (decided_by IS NOT NULL AND decided_at IS NOT NULL)),
  CHECK (status <> 'rejected' OR decision_note IS NOT NULL)
);
CREATE INDEX staff_reports_pending ON staff_reports (created_at) WHERE status = 'pending';
CREATE INDEX staff_reports_time ON staff_reports (created_at DESC);
CREATE INDEX staff_reports_scanner ON staff_reports (scanner_id, created_at DESC);

CREATE TABLE staff_report_lines (
  report_id   uuid NOT NULL REFERENCES staff_reports(id),
  material_id uuid NOT NULL REFERENCES stock_materials(id),
  qty         numeric(12,3) NOT NULL CHECK (qty >= 0),
  PRIMARY KEY (report_id, material_id)
);
CREATE INDEX staff_report_lines_material ON staff_report_lines (material_id);

-- A report says what happened: only its decision may change, once.
CREATE FUNCTION staff_report_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'staff reports are never deleted'; END IF;
  IF OLD.status <> 'pending' THEN RAISE EXCEPTION 'staff report % is already %', OLD.id, OLD.status; END IF;
  IF (NEW.kind, NEW.scanner_id, NEW.station, NEW.amount_minor, NEW.note, NEW.created_at, NEW.client_key)
     IS DISTINCT FROM (OLD.kind, OLD.scanner_id, OLD.station, OLD.amount_minor, OLD.note, OLD.created_at, OLD.client_key) THEN
    RAISE EXCEPTION 'only the decision of a staff report can change';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER staff_reports_guard BEFORE UPDATE OR DELETE ON staff_reports FOR EACH ROW EXECUTE FUNCTION staff_report_guard();
CREATE TRIGGER staff_report_lines_append_only BEFORE UPDATE OR DELETE ON staff_report_lines FOR EACH ROW EXECUTE FUNCTION reject_mutation();

GRANT SELECT, INSERT, UPDATE ON stock_materials, staff_reports TO tf_app;
GRANT SELECT, INSERT ON staff_report_lines TO tf_app;

CREATE TRIGGER stock_materials_live AFTER INSERT OR UPDATE OR DELETE ON stock_materials FOR EACH ROW EXECUTE FUNCTION notify_change();
CREATE TRIGGER staff_reports_live AFTER INSERT OR UPDATE ON staff_reports FOR EACH ROW EXECUTE FUNCTION notify_change();
