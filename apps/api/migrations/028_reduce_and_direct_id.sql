-- 028:
--  • The gate cashier may lower this visit's reward (points or cash) below the table, without the administration.
--    The visit keeps what was taken off, so the reports show the table amount and the cut.
--  • A driver without phone or card: after finding them by phone number and comparing the license photo, the cashier
--    confirms and serves them at once ("direct"), within the day's count; above it the administration approves.
ALTER TABLE visits ADD COLUMN reduced_points int NOT NULL DEFAULT 0 CHECK (reduced_points >= 0);
ALTER TABLE visits ADD COLUMN reduced_cash_minor bigint NOT NULL DEFAULT 0 CHECK (reduced_cash_minor >= 0);

ALTER TABLE manual_identifications DROP CONSTRAINT manual_identifications_method_check;
ALTER TABLE manual_identifications ADD CONSTRAINT manual_identifications_method_check CHECK (method IN ('pin','approval','direct'));
