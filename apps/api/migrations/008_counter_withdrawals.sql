-- 008: a cashier scans the driver's QR and pays a withdrawal on the spot.
ALTER TABLE withdrawals ADD COLUMN at_counter boolean NOT NULL DEFAULT false;
ALTER TABLE qr_nonce_uses DROP CONSTRAINT qr_nonce_uses_purpose_check;
ALTER TABLE qr_nonce_uses ADD CONSTRAINT qr_nonce_uses_purpose_check CHECK (purpose IN ('REWARD','PURCHASE','WITHDRAW'));
