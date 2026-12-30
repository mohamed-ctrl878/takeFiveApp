-- 029: food or drinks given as a bonus never end: the person receives them whenever they come.
-- A lot that never ends has expires_at = 'infinity' (every "still valid" check is expires_at > now()).
-- The old rule first, then clear the old validity, then the new rule (bonuses already made carry a validity).
ALTER TABLE bonuses DROP CONSTRAINT bonuses_food;
UPDATE bonuses SET food_valid_hours = NULL WHERE food_valid_hours IS NOT NULL;
ALTER TABLE bonuses ADD CONSTRAINT bonuses_food CHECK ((asset = 'FOOD') = (food_kind_id IS NOT NULL) AND food_valid_hours IS NULL);

-- What was already given and not yet ended stays until it is received.
UPDATE food_lots SET expires_at = 'infinity'
 WHERE closed_at IS NULL AND id IN (SELECT food_lot_id FROM bonus_payouts WHERE food_lot_id IS NOT NULL);
