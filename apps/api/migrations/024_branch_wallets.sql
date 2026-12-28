-- 024: balances per branch (stage 2 of branches).
--  • A driver's points, cash and food are kept in "pockets": each pocket says in which branches it may be used.
--    What a branch gives (a visit, a cashier's addition) goes to a pocket of that branch only.
--    A bonus from the administration belongs to the driver and may be used in the branches it names (none = every branch).
--  • Spending at a branch takes from the pockets usable there: that branch's own first, then wider ones.
--  • Everything held before branches belongs to «الفرع الرئيسي». A place worker's daily food stays usable everywhere.
--  `branches` is kept sorted and without repeats; an empty array means every branch.
ALTER TABLE wallets ADD COLUMN branches uuid[] NOT NULL DEFAULT '{}';
UPDATE wallets SET branches = ARRAY[main_branch()] WHERE kind = 'driver';
DROP INDEX wallets_user_code;
CREATE UNIQUE INDEX wallets_user_code ON wallets (user_id, code, branches) WHERE user_id IS NOT NULL;

ALTER TABLE food_lots ADD COLUMN branches uuid[] NOT NULL DEFAULT '{}';
UPDATE food_lots SET branches = ARRAY[main_branch()] WHERE work_day IS NULL;
CREATE INDEX food_lots_branches ON food_lots USING gin (branches) WHERE remaining > 0 AND closed_at IS NULL;

-- Where a bonus may be used (empty = every branch).
ALTER TABLE bonuses ADD COLUMN branch_ids uuid[] NOT NULL DEFAULT '{}';
