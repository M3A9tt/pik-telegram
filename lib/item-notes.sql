-- Замечание к годному изделию (например, пиксель с частично работающими цветами, но по правилам — годное).
-- Не брак и не меняет счётчики. Применяется при каждом migrate.
CREATE TABLE IF NOT EXISTS item_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id uuid NOT NULL,
  actor text NOT NULL REFERENCES members(id),
  text text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 300),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS item_notes_item ON item_notes(item_id, created_at);
