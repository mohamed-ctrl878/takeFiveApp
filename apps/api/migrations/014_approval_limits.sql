-- 014: limits that pass without approval, and reasons picked from lists the administration keeps.
--  • Reasons: each place that asks a cashier for a reason has its own list (food extra, gate extra, manual addition).
--    «أخرى» with a typed reason is allowed per list from the settings (reasonOther). Requests keep the text itself,
--    so renaming or stopping a reason never changes what an old request says.
--  • Gate extra: on top of the table amount, a cashier may give extra points (limit per vehicle) and extra cash (limit per
--    vehicle + passengers' nationality, next to the trip cash). Up to the limit it is given with the visit; the excess
--    becomes a grant request for the administration, linked to the visit.
--  • Food extra keeps its per-kind limit (food_kinds.extra_max) and the kitchen's daily cap.

CREATE TABLE reason_options (
  id         uuid PRIMARY KEY DEFAULT uuid_v7(),
  context    text NOT NULL CHECK (context IN ('food_extra','reward_extra','grant')),
  label_ar   text NOT NULL CHECK (length(btrim(label_ar)) BETWEEN 2 AND 120),
  sort       int NOT NULL DEFAULT 0,
  active     boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT reason_options_unique UNIQUE (context, label_ar)
);
CREATE TRIGGER reason_options_touch BEFORE UPDATE ON reason_options FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER reason_options_live AFTER INSERT OR UPDATE OR DELETE ON reason_options FOR EACH ROW EXECUTE FUNCTION notify_change();
GRANT SELECT, INSERT, UPDATE ON reason_options TO tf_app;

-- A start for each list; the administration edits them.
INSERT INTO reason_options (context, label_ar, sort) VALUES
  ('food_extra', 'رحلة طويلة', 1), ('food_extra', 'طلب قائد الرحلة', 2), ('food_extra', 'عدد الركاب كبير', 3),
  ('reward_extra', 'عدد الركاب كبير', 1), ('reward_extra', 'رحلة طويلة', 2), ('reward_extra', 'سائق مميز', 3),
  ('grant', 'تعويض عن خطأ في التسجيل', 1), ('grant', 'مكافأة من الإدارة', 2);

ALTER TABLE vehicle_classes ADD COLUMN extra_points_max int NOT NULL DEFAULT 0 CHECK (extra_points_max >= 0);
ALTER TABLE vehicle_nationality_rates ADD COLUMN extra_cash_max_minor bigint NOT NULL DEFAULT 0 CHECK (extra_cash_max_minor >= 0);

-- What of the visit's amounts was extra (already inside points / cash_minor), and why.
ALTER TABLE visits
  ADD COLUMN extra_points int NOT NULL DEFAULT 0 CHECK (extra_points >= 0),
  ADD COLUMN extra_cash_minor bigint NOT NULL DEFAULT 0 CHECK (extra_cash_minor >= 0),
  ADD COLUMN extra_reason text;

-- Grant requests: a manual one, or the part of a gate extra above the limit (linked to its visit).
-- auto_approved: under the manual-addition limit, approved at once by the system on the cashier's behalf.
ALTER TABLE grant_requests
  ADD COLUMN source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','reward_extra')),
  ADD COLUMN visit_id uuid REFERENCES visits(id),
  ADD COLUMN auto_approved boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT grant_requests_visit CHECK ((source = 'reward_extra') = (visit_id IS NOT NULL));
CREATE INDEX grant_requests_visit ON grant_requests (visit_id) WHERE visit_id IS NOT NULL;
