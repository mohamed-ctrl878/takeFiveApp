-- 030: a recipe keeps its history. What a sale should have taken is worked out with the recipe of the moment it was sold,
-- so changing a recipe changes what is expected from then on, never the shifts and reports already past.
-- recipe_lines stays the current recipe (the screens read it); recipe_history holds every version with its time.
CREATE TABLE recipe_history (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  item_id     uuid NOT NULL REFERENCES catalog_items(id),
  material_id uuid NOT NULL REFERENCES stock_materials(id),
  qty         numeric(12,3) NOT NULL CHECK (qty > 0 AND qty <= 100000),
  valid_from  timestamptz NOT NULL,
  valid_to    timestamptz,
  CHECK (valid_to IS NULL OR valid_to >= valid_from)
);
CREATE INDEX recipe_history_material ON recipe_history (material_id, item_id, valid_from);
CREATE UNIQUE INDEX recipe_history_open ON recipe_history (item_id, material_id) WHERE valid_to IS NULL;

-- The recipes that exist now have always been the recipe (nothing older is known).
INSERT INTO recipe_history (item_id, material_id, qty, valid_from) SELECT item_id, material_id, qty, '-infinity' FROM recipe_lines;

GRANT SELECT, INSERT, UPDATE, DELETE ON recipe_history TO tf_app;
