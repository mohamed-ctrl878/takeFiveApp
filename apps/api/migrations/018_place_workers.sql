-- 018: place workers. People who work at the rest and take sandwiches and drinks from the counters, beside the drivers
-- and companions. Only the administration registers one (name, phone, ID-card photo). The gate gives them nothing:
-- no points, no cash, no visit. Each work day gives them the food allowance set on their row, renewed at
-- settings.workerDayStartHour and handed out by the food and drinks counters after a scan.
-- Only additions (a wider check, one row, one column): the previous version still runs.

ALTER TABLE vehicle_classes DROP CONSTRAINT vehicle_classes_member_type_check;
ALTER TABLE vehicle_classes ADD CONSTRAINT vehicle_classes_member_type_check
  CHECK (member_type IN ('driver','photographer','security','trip_leader','worker'));
ALTER TABLE driver_profiles DROP CONSTRAINT driver_profiles_member_type_check;
ALTER TABLE driver_profiles ADD CONSTRAINT driver_profiles_member_type_check
  CHECK (member_type IN ('driver','photographer','security','trip_leader','worker'));

-- The worker row: food only, never points (cash is already refused for every row that is not a driver's).
INSERT INTO vehicle_classes (code, name_ar, name_en, reward_points, reward_cash_minor, member_type)
SELECT CASE WHEN EXISTS (SELECT 1 FROM vehicle_classes v WHERE v.code = 'WORKER')
            THEN 'WORKER_' || left(replace(gen_random_uuid()::text, '-', ''), 8) ELSE 'WORKER' END,
       'عامل في المكان', 'Place worker', 0, 0, 'worker'
WHERE NOT EXISTS (SELECT 1 FROM vehicle_classes WHERE member_type = 'worker');
ALTER TABLE vehicle_classes ADD CONSTRAINT vehicle_classes_worker_no_points
  CHECK (member_type <> 'worker' OR (reward_points = 0 AND extra_points_max = 0));

-- A lot from a work day instead of a visit: one per person, kind and day, so the day's allowance is given once.
ALTER TABLE food_lots ADD COLUMN work_day date;
CREATE UNIQUE INDEX food_lots_work_day ON food_lots (user_id, kind_id, work_day) WHERE work_day IS NOT NULL;
