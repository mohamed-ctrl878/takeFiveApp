-- 025: what differs between branches, stage 3a.
--  • A branch may override some settings (wait between visits, cashier limits, food validity...). What it leaves out is
--    the shared value, so a change to the shared settings reaches every branch that did not override it.
--  • A product is sold in every branch (branch_ids empty) or only in the branches listed.
ALTER TABLE branches ADD COLUMN settings jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(settings) = 'object');

ALTER TABLE catalog_items ADD COLUMN branch_ids uuid[] NOT NULL DEFAULT '{}';
CREATE INDEX catalog_items_branches ON catalog_items USING gin (branch_ids);
