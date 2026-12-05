-- Перекличка: мастер нажимает кнопку, за две минуты все отмечаются. Применяется при каждом migrate.
CREATE TABLE IF NOT EXISTS roll_calls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  started_by text NOT NULL REFERENCES members(id),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  deadline timestamptz NOT NULL,
  reported_at timestamptz
);
CREATE TABLE IF NOT EXISTS roll_call_marks (
  roll_call_id uuid NOT NULL REFERENCES roll_calls(id),
  member_id text NOT NULL REFERENCES members(id),
  marked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (roll_call_id, member_id)
);
