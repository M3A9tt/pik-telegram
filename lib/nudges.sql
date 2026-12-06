-- Мастер зовёт сотрудника: сообщение в бот и плашка в «Пике» с ответом. Применяется при каждом migrate.
CREATE TABLE IF NOT EXISTS nudges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sender text NOT NULL REFERENCES members(id),
  member_id text NOT NULL REFERENCES members(id),
  kind text NOT NULL CHECK (kind IN ('come','shift','quiet','break','custom')),
  text text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 300),
  sent_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  delivery text,
  answer text CHECK (answer IN ('ok','help')),
  answered_at timestamptz
);
CREATE INDEX IF NOT EXISTS nudges_member ON nudges(member_id, sent_at DESC);
CREATE INDEX IF NOT EXISTS nudges_sent ON nudges(sent_at);
