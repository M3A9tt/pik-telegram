-- Явка: утром мастер отмечает, кто реально вышел. Применяется при каждом migrate.
CREATE TABLE IF NOT EXISTS attendance (
  day date NOT NULL,
  member_id text NOT NULL REFERENCES members(id),
  present boolean NOT NULL,
  marked_by text NOT NULL REFERENCES members(id),
  marked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (day, member_id)
);
