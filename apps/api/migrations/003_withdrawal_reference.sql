-- 003: every withdrawal gets an automatic, unique reference (WD-100001, WD-100002, …).
-- paid_reference keeps numbers that were typed by hand before this change.
CREATE SEQUENCE withdrawal_reference_seq START 100001;
GRANT USAGE, SELECT ON SEQUENCE withdrawal_reference_seq TO tf_app;
ALTER TABLE withdrawals ADD COLUMN reference text NOT NULL DEFAULT ('WD-' || nextval('withdrawal_reference_seq'));
ALTER TABLE withdrawals ADD CONSTRAINT withdrawals_reference_unique UNIQUE (reference);
