-- 022: a bonus can also give food or drinks: N of a food kind per person, valid for a set time,
-- received at the food or drinks counter with the person's code like the visit meal.
ALTER TABLE bonuses DROP CONSTRAINT bonuses_asset_check;
ALTER TABLE bonuses
  ADD CONSTRAINT bonuses_asset_check CHECK (asset IN ('POINTS','EGP','FOOD')),
  ADD COLUMN food_kind_id uuid REFERENCES food_kinds(id),
  ADD COLUMN food_valid_hours int CHECK (food_valid_hours BETWEEN 1 AND 2160),   -- up to 90 days
  ADD CONSTRAINT bonuses_food CHECK ((asset = 'FOOD') = (food_kind_id IS NOT NULL) AND (asset = 'FOOD') = (food_valid_hours IS NOT NULL));

-- A food payout is a food lot, not a ledger entry.
ALTER TABLE bonus_payouts ALTER COLUMN txn_id DROP NOT NULL;
ALTER TABLE bonus_payouts
  ADD COLUMN food_lot_id uuid REFERENCES food_lots(id),
  ADD CONSTRAINT bonus_payouts_one_kind CHECK ((txn_id IS NULL) <> (food_lot_id IS NULL));

ALTER TABLE food_entries DROP CONSTRAINT food_entries_reason_check;
ALTER TABLE food_entries ADD CONSTRAINT food_entries_reason_check CHECK (reason IN ('grant','redeem','extra','expire','adjust','bonus'));
