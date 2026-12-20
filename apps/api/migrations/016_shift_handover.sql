-- 016: shift handover at the food and drinks counters, and meal options without a sale price.
--  • A cashier ending a shift counts what they leave (stock_count, «ما تركته»). The next cashier of the same counter receives
--    it (shift_in, «ما استلمته»): accepts it as it is, corrects it, or counts from scratch. A receipt equal to the handover
--    approves both by itself; any difference waits for the administration, which is told at once.
--  • A menu item handed out from a meal kind (sandwich: beans, potatoes...) may have no sale price: it is a meal option only.

ALTER TABLE staff_reports DROP CONSTRAINT staff_reports_kind_check;
ALTER TABLE staff_reports ADD CONSTRAINT staff_reports_kind_check CHECK (kind IN ('cash_in','cash_out','stock_in','stock_count','shift_in'));

-- shift_in: the handover it receives (null when there was none to receive), and whether the quantities differ.
ALTER TABLE staff_reports ADD COLUMN handover_id uuid REFERENCES staff_reports(id);
ALTER TABLE staff_reports ADD COLUMN mismatch boolean;
-- Approved by the matching receipt of the next cashier, not by a person.
ALTER TABLE staff_reports ADD COLUMN auto_approved boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX staff_reports_handover_once ON staff_reports (handover_id) WHERE handover_id IS NOT NULL;
CREATE INDEX staff_reports_station_kind ON staff_reports (station, kind, created_at DESC);
ALTER TABLE staff_reports ADD CONSTRAINT staff_reports_shift_in CHECK ((kind = 'shift_in') = (mismatch IS NOT NULL) AND (handover_id IS NULL OR kind = 'shift_in'));

-- A decision has a person, or is the automatic approval of a matching handover.
DO $$
DECLARE n text;
BEGIN
  SELECT conname INTO n FROM pg_constraint
   WHERE conrelid = 'staff_reports'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%decided_by IS NOT NULL%';
  EXECUTE format('ALTER TABLE staff_reports DROP CONSTRAINT %I', n);
END $$;
ALTER TABLE staff_reports ADD CONSTRAINT staff_reports_decided CHECK (
  status = 'pending' OR (decided_at IS NOT NULL AND (decided_by IS NOT NULL OR (auto_approved AND status = 'approved'))));

-- The guard also keeps the new columns as they were written.
CREATE OR REPLACE FUNCTION staff_report_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'staff reports are never deleted'; END IF;
  IF OLD.status <> 'pending' THEN RAISE EXCEPTION 'staff report % is already %', OLD.id, OLD.status; END IF;
  IF (NEW.kind, NEW.scanner_id, NEW.station, NEW.amount_minor, NEW.note, NEW.created_at, NEW.client_key, NEW.handover_id, NEW.mismatch)
     IS DISTINCT FROM (OLD.kind, OLD.scanner_id, OLD.station, OLD.amount_minor, OLD.note, OLD.created_at, OLD.client_key, OLD.handover_id, OLD.mismatch) THEN
    RAISE EXCEPTION 'only the decision of a staff report can change';
  END IF;
  RETURN NEW;
END $$;

-- Meal options: a price is needed only for what is sold.
DO $$
DECLARE n text;
BEGIN
  SELECT conname INTO n FROM pg_constraint
   WHERE conrelid = 'catalog_items'::regclass AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%price_points IS NOT NULL%' AND pg_get_constraintdef(oid) LIKE '%price_cash_minor IS NOT NULL%';
  EXECUTE format('ALTER TABLE catalog_items DROP CONSTRAINT %I', n);
END $$;
ALTER TABLE catalog_items ADD CONSTRAINT catalog_items_priced_or_meal CHECK (price_points IS NOT NULL OR price_cash_minor IS NOT NULL OR food_kind_id IS NOT NULL);
