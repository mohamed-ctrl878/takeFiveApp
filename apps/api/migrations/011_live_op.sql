-- 011: the change notice also says whether the row is new ('INSERT'), so screens can sound only for new items.
CREATE OR REPLACE FUNCTION notify_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r jsonb := to_jsonb(COALESCE(NEW, OLD));
BEGIN
  PERFORM pg_notify('tf_change', json_build_object(
    't', TG_TABLE_NAME,
    'op', TG_OP,
    'id', r->>'id',
    'u', COALESCE(r->>'driver_id', r->>'user_id', CASE WHEN TG_TABLE_NAME = 'users' THEN r->>'id' END),
    's', COALESCE(r->>'scanner_id', r->>'requested_by'),
    'st', r->>'status',
    'r', r->>'role'
  )::text);
  RETURN NULL;
END $$;
