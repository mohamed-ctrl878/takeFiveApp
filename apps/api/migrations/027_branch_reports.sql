-- 027: reports per branch (stage 4 of branches).
--  • Every money transaction says in which branch it happened, so the dashboard can show one branch:
--    a reward, sale or withdrawal at a counter = that counter's branch; something given by the administration for
--    one branch = that branch; for several branches or all of them = none (it shows under «كل الفروع» only).
--  • A withdrawal is in the branch of the counter that paid it.
ALTER TABLE ledger_transactions ADD COLUMN branch_id uuid REFERENCES branches(id);
ALTER TABLE withdrawals ADD COLUMN branch_id uuid REFERENCES branches(id);

-- Before branches everything was the main branch; since then a transaction follows its visit, its order or its cashier.
ALTER TABLE ledger_transactions DISABLE TRIGGER USER;
UPDATE ledger_transactions t SET branch_id = COALESCE(
  (SELECT v.branch_id FROM visits v WHERE v.txn_id = t.id LIMIT 1),
  (SELECT o.branch_id FROM orders o WHERE o.txn_id = t.id LIMIT 1),
  (SELECT u.branch_id FROM users u WHERE u.id = t.actor_id),
  main_branch());
ALTER TABLE ledger_transactions ENABLE TRIGGER USER;

ALTER TABLE withdrawals DISABLE TRIGGER USER;
UPDATE withdrawals w SET branch_id = (SELECT t.branch_id FROM ledger_transactions t WHERE t.id = w.hold_txn_id);
ALTER TABLE withdrawals ENABLE TRIGGER USER;

/** A transaction recorded by a cashier or a branch manager without a branch takes theirs. */
CREATE FUNCTION stamp_txn_branch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.branch_id IS NULL AND NEW.actor_id IS NOT NULL THEN
    SELECT u.branch_id INTO NEW.branch_id FROM users u WHERE u.id = NEW.actor_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ledger_transactions_stamp_branch BEFORE INSERT ON ledger_transactions FOR EACH ROW EXECUTE FUNCTION stamp_txn_branch();

/** A withdrawal is in the branch where its money was held. */
CREATE FUNCTION stamp_withdrawal_branch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.branch_id IS NULL THEN
    SELECT t.branch_id INTO NEW.branch_id FROM ledger_transactions t WHERE t.id = NEW.hold_txn_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER withdrawals_stamp_branch BEFORE INSERT ON withdrawals FOR EACH ROW EXECUTE FUNCTION stamp_withdrawal_branch();

CREATE INDEX ledger_transactions_branch_time ON ledger_transactions (branch_id, occurred_at);
CREATE INDEX withdrawals_branch ON withdrawals (branch_id) WHERE branch_id IS NOT NULL;
