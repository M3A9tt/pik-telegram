-- Телеметрия интерфейса: что люди нажимают, какие экраны открывают, где ошибки и сколько времени уходит.
-- Только действия в «Пике», без содержимого полей. Хранится 120 дней. Применяется при каждом migrate.
CREATE TABLE IF NOT EXISTS ui_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  member_id text REFERENCES members(id),
  session text NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  props jsonb NOT NULL DEFAULT '{}'::jsonb,
  at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS ui_events_at ON ui_events(at);
CREATE INDEX IF NOT EXISTS ui_events_name_at ON ui_events(name, at);
DELETE FROM ui_events WHERE at < now() - interval '120 days';
