-- 020: the gate cashier may take points or cash off a balance by hand (a correction).
-- Up to the cashier's daily limit (settings.gateDeductNoApproval) it is done at once; above it the request waits
-- for an owner/admin like a manual addition. Same table as additions, told apart by `direction`.
ALTER TABLE grant_requests
  ADD COLUMN direction text NOT NULL DEFAULT 'add' CHECK (direction IN ('add','deduct')),
  ADD CONSTRAINT grant_requests_deduct_manual CHECK (direction = 'add' OR source = 'manual');

ALTER TABLE reason_options DROP CONSTRAINT reason_options_context_check;
ALTER TABLE reason_options ADD CONSTRAINT reason_options_context_check CHECK (context IN ('food_extra','reward_extra','grant','identify','deduct'));
INSERT INTO reason_options (context, label_ar, sort) VALUES
  ('deduct', 'مكافأة أُضيفت بالخطأ', 1), ('deduct', 'إضافة مكررة', 2), ('deduct', 'مبلغ أكبر من المستحق', 3);
