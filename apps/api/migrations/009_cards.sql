-- 009: printed cards. A card carries a permanent random code and belongs to one account for its whole life.
-- blank -> linked -> cancelled. A cancelled card is never used again, so a stolen or photographed one stays dead.
CREATE TABLE cards (
  id            uuid PRIMARY KEY DEFAULT uuid_v7(),
  serial        int GENERATED ALWAYS AS IDENTITY UNIQUE,  -- printed on the card, for people; it gives no access
  code_hash     text NOT NULL UNIQUE,
  code_enc      text NOT NULL,                            -- needed to print the card
  status        text NOT NULL DEFAULT 'blank' CHECK (status IN ('blank','linked','cancelled')),
  user_id       uuid REFERENCES users(id),                -- kept after cancelling, for history
  created_by    uuid REFERENCES users(id),
  linked_by     uuid REFERENCES users(id),
  linked_at     timestamptz,
  cancelled_by  uuid REFERENCES users(id),
  cancelled_at  timestamptz,
  cancel_reason text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cards_owner CHECK (status = 'cancelled' OR (status = 'linked') = (user_id IS NOT NULL))
);
CREATE UNIQUE INDEX cards_one_per_user ON cards (user_id) WHERE status = 'linked';
CREATE TRIGGER cards_touch BEFORE UPDATE ON cards FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
GRANT SELECT, INSERT, UPDATE ON cards TO tf_app;
