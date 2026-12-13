-- 004: trip cash depends on the vehicle AND the passengers' nationality; the cashier picks both on every visit.
-- Points stay on vehicle_classes.reward_points. vehicle_classes.reward_cash_minor is frozen: it is only read when the
-- admin approves an old offline event that was recorded before nationalities existed.
CREATE TABLE nationalities (
  id         uuid PRIMARY KEY DEFAULT uuid_v7(),
  name_ar    text NOT NULL CONSTRAINT nationalities_name_unique UNIQUE,
  active     boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER nationalities_touch BEFORE UPDATE ON nationalities FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE vehicle_nationality_rates (
  id               uuid PRIMARY KEY DEFAULT uuid_v7(),
  vehicle_class_id uuid NOT NULL REFERENCES vehicle_classes(id),
  nationality_id   uuid NOT NULL REFERENCES nationalities(id),
  cash_minor       bigint NOT NULL CHECK (cash_minor > 0), -- per trip, not per passenger
  active           boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT vehicle_nationality_rates_pair_unique UNIQUE (vehicle_class_id, nationality_id)
);
CREATE TRIGGER vehicle_nationality_rates_touch BEFORE UPDATE ON vehicle_nationality_rates FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
GRANT SELECT, INSERT, UPDATE ON nationalities, vehicle_nationality_rates TO tf_app;

ALTER TABLE vehicle_classes ALTER COLUMN reward_cash_minor SET DEFAULT 0;

ALTER TABLE visits
  ADD COLUMN nationality_id uuid REFERENCES nationalities(id),
  ALTER COLUMN vehicle_class_id DROP NOT NULL,
  ADD CONSTRAINT visits_reward_has_vehicle CHECK (outcome = 'NONE' OR vehicle_class_id IS NOT NULL);

-- Drivers no longer choose a vehicle when registering; companions still point at their fixed reward row.
ALTER TABLE driver_profiles
  ALTER COLUMN vehicle_class_id DROP NOT NULL,
  ADD CONSTRAINT driver_profiles_companion_reward CHECK (member_type = 'driver' OR vehicle_class_id IS NOT NULL);

-- Optional bank/InstaPay operation number typed when confirming the payment (the WD- reference stays automatic).
ALTER TABLE withdrawals ADD COLUMN bank_reference text;
