-- Станции постов (черновик): общий компьютер, например в чистой зоне, без Telegram.
-- Ответственные раз в час вносят, сколько сделано, и при желании причину просадки.
-- Записи хранятся отдельно от тапов и в общую сводку пока не входят.
-- Применяется при каждом migrate без номера, как zones.sql.
CREATE TABLE IF NOT EXISTS stations (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  zone_id text REFERENCES zones(id),
  token_hash text UNIQUE,
  pair_code_hash text UNIQUE,
  pair_expires_at timestamptz,
  paired_at timestamptz,
  created_by text NOT NULL REFERENCES members(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz
);

CREATE TABLE IF NOT EXISTS station_entries (
  id uuid PRIMARY KEY,
  station_id uuid NOT NULL REFERENCES stations(id),
  counter_id uuid NOT NULL REFERENCES counters(id),
  hour_start timestamptz NOT NULL,
  good integer NOT NULL CHECK (good BETWEEN 0 AND 100000),
  defects integer NOT NULL CHECK (defects BETWEEN 0 AND 100000),
  note text NOT NULL DEFAULT '' CHECK (char_length(note) <= 200),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  removed_at timestamptz,
  CHECK (good + defects > 0 OR note <> '')
);
CREATE INDEX IF NOT EXISTS station_entries_hour ON station_entries(hour_start) WHERE removed_at IS NULL;
