-- 012: food wallet. Each visit gives the person a set of food units (sandwich, water, drink...) by vehicle or companion type.
-- The kitchen cashier hands them out after scanning. Units expire after foodValidHours. Separate from the money ledger,
-- with the same rules: movements are append-only and every lot's remaining count is explained by its movements.

CREATE TABLE food_kinds (
  id         uuid PRIMARY KEY DEFAULT uuid_v7(),
  code       text NOT NULL UNIQUE,
  name_ar    text NOT NULL,
  sort       int NOT NULL DEFAULT 0,
  -- Units a kitchen cashier may add on top of the balance, per person per visit, without asking the administration.
  extra_max  int NOT NULL DEFAULT 1 CHECK (extra_max BETWEEN 0 AND 20),
  active     boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER food_kinds_touch BEFORE UPDATE ON food_kinds FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- Which menu items are handed out from which kind (tea and Turkish coffee both from "hot drink").
ALTER TABLE catalog_items ADD COLUMN food_kind_id uuid REFERENCES food_kinds(id);

-- What one visit gives, per vehicle (drivers) or companion type.
CREATE TABLE vehicle_food_allowances (
  vehicle_class_id uuid NOT NULL REFERENCES vehicle_classes(id),
  food_kind_id     uuid NOT NULL REFERENCES food_kinds(id),
  qty              int NOT NULL CHECK (qty BETWEEN 1 AND 20),
  PRIMARY KEY (vehicle_class_id, food_kind_id)
);

ALTER TABLE visits ADD COLUMN food_units int NOT NULL DEFAULT 0;
ALTER TABLE visits ADD COLUMN food jsonb;

-- One lot per kind per visit. Handing out takes from the lot that ends first.
CREATE TABLE food_lots (
  id         uuid PRIMARY KEY DEFAULT uuid_v7(),
  user_id    uuid NOT NULL REFERENCES users(id),
  kind_id    uuid NOT NULL REFERENCES food_kinds(id),
  visit_id   uuid REFERENCES visits(id),
  qty        int NOT NULL CHECK (qty > 0),
  remaining  int NOT NULL CHECK (remaining >= 0 AND remaining <= qty),
  expires_at timestamptz NOT NULL,
  closed_at  timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX food_lots_open ON food_lots (user_id, expires_at) WHERE remaining > 0 AND closed_at IS NULL;
CREATE INDEX food_lots_expiring ON food_lots (expires_at) WHERE remaining > 0 AND closed_at IS NULL;

CREATE TABLE food_extra_requests (
  id            uuid PRIMARY KEY DEFAULT uuid_v7(),
  client_key    uuid NOT NULL UNIQUE,
  driver_id     uuid NOT NULL REFERENCES users(id),
  scanner_id    uuid NOT NULL REFERENCES users(id),
  device_id     uuid REFERENCES scanner_devices(id),
  lines         jsonb NOT NULL,
  reason        text NOT NULL,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','expired')),
  expires_at    timestamptz NOT NULL,
  decided_by    uuid REFERENCES users(id),
  decided_at    timestamptz,
  reject_reason text,
  order_id      uuid,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX food_extra_requests_pending ON food_extra_requests (created_at) WHERE status = 'pending';

-- Food handed out is an order paid in FOOD units: same receipt numbers, lists and reports as other sales.
ALTER TABLE orders DROP CONSTRAINT orders_pay_asset_check;
ALTER TABLE orders ADD CONSTRAINT orders_pay_asset_check CHECK (pay_asset IN ('POINTS','EGP','FOOD'));
ALTER TABLE food_extra_requests ADD CONSTRAINT food_extra_requests_order FOREIGN KEY (order_id) REFERENCES orders(id);
-- Units given on top of the balance (approved by the limits or by the administration).
ALTER TABLE order_items ADD COLUMN extra_qty int NOT NULL DEFAULT 0 CHECK (extra_qty >= 0 AND extra_qty <= qty);
ALTER TABLE order_items ADD COLUMN food_kind_id uuid REFERENCES food_kinds(id);

CREATE TABLE food_entries (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES users(id),
  kind_id    uuid NOT NULL REFERENCES food_kinds(id),
  lot_id     uuid REFERENCES food_lots(id),
  qty        int NOT NULL CHECK (qty <> 0),
  reason     text NOT NULL CHECK (reason IN ('grant','redeem','extra','expire','adjust')),
  visit_id   uuid REFERENCES visits(id),
  order_id   uuid REFERENCES orders(id),
  request_id uuid REFERENCES food_extra_requests(id),
  note       text,
  actor_id   uuid REFERENCES users(id),
  device_id  uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- A movement on a lot is never an extra; an extra never touches a lot.
  CHECK ((reason = 'extra') = (lot_id IS NULL))
);
CREATE INDEX food_entries_user ON food_entries (user_id, id DESC);
CREATE INDEX food_entries_lot ON food_entries (lot_id);
CREATE TRIGGER food_entries_append_only BEFORE UPDATE OR DELETE ON food_entries FOR EACH ROW EXECUTE FUNCTION reject_mutation();

GRANT SELECT, INSERT, UPDATE ON food_kinds, food_lots, food_extra_requests TO tf_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON vehicle_food_allowances TO tf_app;
GRANT SELECT, INSERT ON food_entries TO tf_app;

-- Open screens follow these at once (see services/live.ts).
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['food_kinds', 'food_lots', 'food_extra_requests']
  LOOP
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION notify_change()', t || '_live', t);
  END LOOP;
END $$;
-- Its key has no id column: the statement-level notice is enough (the config topic reloads everything).
CREATE TRIGGER vehicle_food_allowances_live AFTER INSERT OR UPDATE OR DELETE ON vehicle_food_allowances
  FOR EACH STATEMENT EXECUTE FUNCTION notify_change();
