-- 023: branches of the rest in different places (one company, not tenants).
--  • Staff (cashiers) work in one branch; an admin may be tied to one branch (a branch manager) or to none (all branches).
--    The owner is never tied. Drivers and companions belong to no branch.
--  • Whatever a cashier records belongs to the cashier's branch at that moment: visits, sales, requests, scans, reports.
--    The branch is stamped on insert from the cashier, so every path (online, offline sync, card) gets it, and never changes.
--  • Everything recorded before branches belongs to «الفرع الرئيسي».
CREATE TABLE branches (
  id         uuid PRIMARY KEY DEFAULT uuid_v7(),
  name_ar    text NOT NULL UNIQUE CHECK (length(trim(name_ar)) >= 2),
  address    text,
  phone      text,
  active     boolean NOT NULL DEFAULT true,
  sort       int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER branches_touch BEFORE UPDATE ON branches FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER branches_live AFTER INSERT OR UPDATE OR DELETE ON branches FOR EACH ROW EXECUTE FUNCTION notify_change();
INSERT INTO branches (name_ar, sort) VALUES ('الفرع الرئيسي', 0);

/** The first branch: where the records from before branches went, and the fallback for a record with no cashier branch. */
CREATE FUNCTION main_branch() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT id FROM branches ORDER BY created_at, id LIMIT 1 $$;

ALTER TABLE users ADD COLUMN branch_id uuid REFERENCES branches(id);
UPDATE users SET branch_id = main_branch() WHERE role = 'scanner';
ALTER TABLE users ADD CONSTRAINT users_branch CHECK (CASE role WHEN 'scanner' THEN branch_id IS NOT NULL WHEN 'admin' THEN true ELSE branch_id IS NULL END);
CREATE INDEX users_branch ON users (branch_id) WHERE branch_id IS NOT NULL;
DROP TRIGGER users_live ON users;
CREATE TRIGGER users_live AFTER UPDATE OF status, role, station, name, branch_id ON users FOR EACH ROW EXECUTE FUNCTION notify_change();

-- A tablet stands in one branch; only that branch's cashiers sign in on it.
ALTER TABLE scanner_devices ADD COLUMN branch_id uuid REFERENCES branches(id);
UPDATE scanner_devices SET branch_id = main_branch();
ALTER TABLE scanner_devices ALTER COLUMN branch_id SET NOT NULL;

/** Stamps branch_id from the cashier in column TG_ARGV[0] (or the main branch when the record has no cashier with a branch). */
CREATE FUNCTION stamp_branch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.branch_id IS NULL THEN
    SELECT u.branch_id INTO NEW.branch_id FROM users u WHERE u.id = (to_jsonb(NEW)->>TG_ARGV[0])::uuid;
    IF NEW.branch_id IS NULL THEN NEW.branch_id := main_branch(); END IF;
  END IF;
  RETURN NEW;
END $$;

DO $$
DECLARE t text; col text;
BEGIN
  FOR t, col IN VALUES ('visits','scanner_id'), ('orders','scanner_id'), ('grant_requests','requested_by'), ('qr_scans','scanner_id'),
    ('staff_reports','scanner_id'), ('food_extra_requests','scanner_id'), ('manual_identifications','scanner_id'), ('flagged_events','scanner_id')
  LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN branch_id uuid REFERENCES branches(id)', t);
    EXECUTE format('ALTER TABLE %I DISABLE TRIGGER USER', t);
    EXECUTE format('UPDATE %I SET branch_id = main_branch()', t);
    EXECUTE format('ALTER TABLE %I ENABLE TRIGGER USER', t);
    EXECUTE format('ALTER TABLE %I ALTER COLUMN branch_id SET NOT NULL', t);
    EXECUTE format('CREATE INDEX %I ON %I (branch_id)', t || '_branch', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT ON %I FOR EACH ROW EXECUTE FUNCTION stamp_branch(%L)', t || '_stamp_branch', t, col);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON branches TO tf_app;
