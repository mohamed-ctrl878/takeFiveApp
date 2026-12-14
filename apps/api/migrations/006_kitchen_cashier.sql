-- 006: kitchen/cafe cashiers sell menu items only (station = 'kitchen'); everyone else stays a gate cashier.
ALTER TABLE users ADD COLUMN station text NOT NULL DEFAULT 'gate' CHECK (station IN ('gate','kitchen'));

-- Receipt numbers: unique, increasing, given only to paid orders whichever way they were paid.
ALTER TABLE orders ADD COLUMN receipt_no bigint UNIQUE;
CREATE SEQUENCE orders_receipt_no_seq START 1001 OWNED BY orders.receipt_no;
UPDATE orders o SET receipt_no = x.n FROM (
  SELECT id, 1000 + row_number() OVER (ORDER BY confirmed_at, created_at, id) AS n FROM orders WHERE status = 'paid') x WHERE x.id = o.id;
SELECT setval('orders_receipt_no_seq', COALESCE((SELECT max(receipt_no) FROM orders), 1000) + 1, false);
GRANT USAGE ON SEQUENCE orders_receipt_no_seq TO tf_app;

CREATE FUNCTION set_receipt_no() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.receipt_no := nextval('orders_receipt_no_seq');
  RETURN NEW;
END $$;
CREATE TRIGGER orders_receipt_no BEFORE INSERT OR UPDATE OF status ON orders
  FOR EACH ROW WHEN (NEW.status = 'paid' AND NEW.receipt_no IS NULL) EXECUTE FUNCTION set_receipt_no();
