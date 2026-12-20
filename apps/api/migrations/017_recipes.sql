-- 017: standard recipes. What one unit of a menu item (a cup of tea, a bean sandwich) takes from the counter's materials:
--  grams of a material counted by weight, pieces of one counted by number. What was sold between two counts times the
--  recipes gives the expected use, compared with the use the counts show. Only additions: the previous version still runs.

CREATE TABLE recipe_lines (
  item_id     uuid NOT NULL REFERENCES catalog_items(id),
  material_id uuid NOT NULL REFERENCES stock_materials(id),
  qty         numeric(12,3) NOT NULL CHECK (qty > 0 AND qty <= 100000),
  PRIMARY KEY (item_id, material_id)
);
CREATE INDEX recipe_lines_material ON recipe_lines (material_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON recipe_lines TO tf_app;
CREATE TRIGGER recipe_lines_live AFTER INSERT OR UPDATE OR DELETE ON recipe_lines FOR EACH ROW EXECUTE FUNCTION notify_change();
