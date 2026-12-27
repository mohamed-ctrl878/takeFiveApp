-- 021: bonuses from the administration, to one person or a group, once or repeating.
-- The worker pays each due bonus: one run = one ledger ADJUSTMENT per person (idempotent per run and person).
CREATE TABLE bonuses (
  id            uuid PRIMARY KEY DEFAULT uuid_v7(),
  title         text NOT NULL CHECK (length(btrim(title)) BETWEEN 2 AND 120),   -- shown to the person
  asset         text NOT NULL CHECK (asset IN ('POINTS','EGP')),
  amount        bigint NOT NULL CHECK (amount > 0),                              -- per person: points, or piastres
  -- Who gets it: all drivers, chosen account types, a chosen list (one person included), or the top of the group ranking.
  target        text NOT NULL CHECK (target IN ('drivers','types','list','top')),
  member_types  text[] NOT NULL DEFAULT '{}',
  driver_ids    uuid[] NOT NULL DEFAULT '{}',
  top_n         int CHECK (top_n BETWEEN 1 AND 100),
  -- Repeating only: pay only those who came to the rest during the period since the last payment.
  only_visited  boolean NOT NULL DEFAULT false,
  every_n       int CHECK (every_n BETWEEN 1 AND 365),                           -- null = once
  every_unit    text CHECK (every_unit IN ('day','week','month')),
  starts_at     timestamptz NOT NULL,
  ends_at       timestamptz,
  next_run_at   timestamptz,                                                     -- null when it will not run again
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','ended')),
  created_by    uuid NOT NULL REFERENCES users(id),
  ended_by      uuid REFERENCES users(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bonuses_repeat CHECK ((every_n IS NULL) = (every_unit IS NULL)),
  CONSTRAINT bonuses_types CHECK (target <> 'types' OR cardinality(member_types) > 0),
  CONSTRAINT bonuses_list CHECK (target <> 'list' OR cardinality(driver_ids) > 0),
  CONSTRAINT bonuses_top CHECK ((target = 'top') = (top_n IS NOT NULL)),
  CONSTRAINT bonuses_visited CHECK (NOT only_visited OR every_n IS NOT NULL)
);
CREATE INDEX bonuses_due ON bonuses (next_run_at) WHERE status = 'active';
CREATE TRIGGER bonuses_touch BEFORE UPDATE ON bonuses FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER bonuses_live AFTER INSERT OR UPDATE ON bonuses FOR EACH ROW EXECUTE FUNCTION notify_change();
GRANT SELECT, INSERT, UPDATE ON bonuses TO tf_app;

CREATE TABLE bonus_runs (
  id           uuid PRIMARY KEY DEFAULT uuid_v7(),
  bonus_id     uuid NOT NULL REFERENCES bonuses(id),
  due_at       timestamptz NOT NULL,         -- the scheduled time this run pays for
  period_from  timestamptz NOT NULL,         -- the period looked at (visits, ranking)
  period_to    timestamptz NOT NULL,
  recipients   int NOT NULL DEFAULT 0,
  total        bigint NOT NULL DEFAULT 0,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT bonus_runs_once UNIQUE (bonus_id, due_at)
);
CREATE TRIGGER bonus_runs_live AFTER INSERT ON bonus_runs FOR EACH ROW EXECUTE FUNCTION notify_change();
GRANT SELECT, INSERT, UPDATE ON bonus_runs TO tf_app;

CREATE TABLE bonus_payouts (
  run_id     uuid NOT NULL REFERENCES bonus_runs(id),
  driver_id  uuid NOT NULL REFERENCES users(id),
  amount     bigint NOT NULL CHECK (amount > 0),
  txn_id     uuid NOT NULL REFERENCES ledger_transactions(id),
  PRIMARY KEY (run_id, driver_id)
);
CREATE INDEX bonus_payouts_driver ON bonus_payouts (driver_id);
GRANT SELECT, INSERT ON bonus_payouts TO tf_app;
