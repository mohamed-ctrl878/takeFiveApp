-- 010: tell the API about every change that an open screen should show at once.
-- The API listens on 'tf_change' and forwards a small event to the right people over the socket.
-- NOTIFY is sent only when the transaction commits (nothing on rollback), so the API and the worker
-- both reach open screens without extra code. The message has ids and a status, never personal data.
CREATE FUNCTION notify_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r jsonb := to_jsonb(COALESCE(NEW, OLD));
BEGIN
  PERFORM pg_notify('tf_change', json_build_object(
    't', TG_TABLE_NAME,
    'id', r->>'id',
    'u', COALESCE(r->>'driver_id', r->>'user_id', CASE WHEN TG_TABLE_NAME = 'users' THEN r->>'id' END),
    's', COALESCE(r->>'scanner_id', r->>'requested_by'),
    'st', r->>'status',
    'r', r->>'role'
  )::text);
  RETURN NULL;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['driver_profiles', 'driver_devices', 'notifications', 'cards', 'withdrawals', 'grant_requests',
    'flagged_events', 'anomaly_alerts', 'visits', 'orders', 'catalog_items', 'vehicle_classes', 'nationalities',
    'vehicle_nationality_rates', 'rest_settings', 'staff_device_bindings']
  LOOP
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION notify_change()', t || '_live', t);
  END LOOP;
END $$;

-- Balances of drivers only (system wallets have no row-level balance).
CREATE TRIGGER wallets_live AFTER UPDATE OF balance ON wallets FOR EACH ROW WHEN (NEW.kind = 'driver') EXECUTE FUNCTION notify_change();
-- Accounts and cashier devices: only the columns that matter, not login counters or last-seen times.
CREATE TRIGGER users_live_new AFTER INSERT ON users FOR EACH ROW EXECUTE FUNCTION notify_change();
CREATE TRIGGER users_live AFTER UPDATE OF status, role, station, name ON users FOR EACH ROW EXECUTE FUNCTION notify_change();
CREATE TRIGGER scanner_devices_live_new AFTER INSERT ON scanner_devices FOR EACH ROW EXECUTE FUNCTION notify_change();
CREATE TRIGGER scanner_devices_live AFTER UPDATE OF status, name ON scanner_devices FOR EACH ROW EXECUTE FUNCTION notify_change();
