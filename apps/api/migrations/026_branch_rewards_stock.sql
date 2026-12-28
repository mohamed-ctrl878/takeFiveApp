-- 026: what differs between branches, stage 3b.
--  • Reward amounts: a branch may set its own points (and extra) for a vehicle, and its own trip cash for a vehicle and
--    nationality. A row here is the branch's own amount; no row = the shared table.
--  • The visit meal: a branch may set its own meal for a vehicle or companion type (the whole list; an empty list = no meal).
--  • Stock: a material is kept in every branch (branch_ids empty) or only the listed ones. Counts, deliveries, handovers and
--    expected use are per branch (staff_reports already carry the branch of the cashier).
CREATE TABLE branch_vehicle_rewards (
  branch_id        uuid NOT NULL REFERENCES branches(id),
  vehicle_class_id uuid NOT NULL REFERENCES vehicle_classes(id),
  reward_points    int NOT NULL CHECK (reward_points >= 0),
  extra_points_max int CHECK (extra_points_max >= 0), -- null = the shared extra
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (branch_id, vehicle_class_id)
);
CREATE TABLE branch_trip_rates (
  branch_id            uuid NOT NULL REFERENCES branches(id),
  vehicle_class_id     uuid NOT NULL REFERENCES vehicle_classes(id),
  nationality_id       uuid NOT NULL REFERENCES nationalities(id),
  cash_minor           bigint NOT NULL CHECK (cash_minor > 0),
  extra_cash_max_minor bigint CHECK (extra_cash_max_minor >= 0), -- null = the shared extra
  updated_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (branch_id, vehicle_class_id, nationality_id)
);
CREATE TABLE branch_meals (
  branch_id        uuid NOT NULL REFERENCES branches(id),
  vehicle_class_id uuid NOT NULL REFERENCES vehicle_classes(id),
  items            jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(items) = 'array'), -- [{food_kind_id, qty}]
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (branch_id, vehicle_class_id)
);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['branch_vehicle_rewards', 'branch_trip_rates', 'branch_meals'] LOOP
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH STATEMENT EXECUTE FUNCTION notify_change()', t || '_live', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO tf_app', t);
  END LOOP;
END $$;

ALTER TABLE stock_materials ADD COLUMN branch_ids uuid[] NOT NULL DEFAULT '{}';
CREATE INDEX staff_reports_branch_station ON staff_reports (branch_id, station, created_at);
