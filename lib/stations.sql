-- Станции постов (черновик): общий компьютер, например в чистой зоне, без Telegram.
-- Ответственные раз в час вносят, сколько сделано, и при желании причину просадки.
-- Записи хранятся отдельно от тапов; в сводку, «Цех» и рассылку входят через count-contributions.ts.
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

-- Личный номер сотрудника для станции: вводится при каждой записи вместо входа.
-- Это не пароль, а подпись: номер видят сам сотрудник и администратор.
CREATE SEQUENCE IF NOT EXISTS member_station_numbers START 101;
ALTER TABLE members ADD COLUMN IF NOT EXISTS station_number integer UNIQUE DEFAULT nextval('member_station_numbers');
ALTER SEQUENCE member_station_numbers OWNED BY members.station_number;
-- 2026-12-07: номер для станции берётся только из чата обедов. Автономер 101, 102… больше не выдаётся,
-- а уже выданные автономера снимаются один раз (номера из чата обедов четырёхзначные и не трогаются).
ALTER TABLE members ALTER COLUMN station_number DROP DEFAULT;
CREATE TABLE IF NOT EXISTS pik_once (name text PRIMARY KEY, done_at timestamptz NOT NULL DEFAULT now());
DO $$
BEGIN
  INSERT INTO pik_once (name) VALUES ('station-autonumbers-cleared');
  UPDATE members SET station_number = NULL WHERE station_number < 1000;
EXCEPTION WHEN unique_violation THEN NULL;
END $$;
ALTER TABLE station_entries ADD COLUMN IF NOT EXISTS member_id text REFERENCES members(id);

-- Станции включает владелец. По умолчанию выключено: страница станции, её API и номера в профиле скрыты.
CREATE TABLE IF NOT EXISTS app_features (
  name text PRIMARY KEY,
  enabled boolean NOT NULL DEFAULT false,
  changed_by text REFERENCES members(id),
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- Таблица станций по ссылке: администратор открывает просмотр без Telegram (для начальника,
-- экрана в цехе, общего чата). Активна одна ссылка; новая ссылка или закрытие отключают прежнюю.
-- Ключ хранится как есть, чтобы администратор мог снова скопировать ссылку; он даёт только чтение.
CREATE TABLE IF NOT EXISTS station_board_links (
  id uuid PRIMARY KEY,
  token text NOT NULL UNIQUE,
  created_by text NOT NULL REFERENCES members(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS station_board_links_active ON station_board_links ((true)) WHERE revoked_at IS NULL;

-- 2026-12-07: номер с обедов работает на станции и у тех, кого нет в «Пике» (нет Telegram).
-- Список обедов сохраняется целиком: номер → фамилия. Если номер есть у сотрудника «Пика», он главнее.
CREATE TABLE IF NOT EXISTS station_people (
  number integer PRIMARY KEY CHECK (number > 0),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  saved_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE station_entries ADD COLUMN IF NOT EXISTS person_number integer;
ALTER TABLE station_entries ADD COLUMN IF NOT EXISTS person_name text;
-- Откуда номер: чат обедов, администратор вручную или сам человек на станции при первом вводе.
ALTER TABLE station_people ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'chat';
ALTER TABLE station_people DROP CONSTRAINT IF EXISTS station_people_source_check;
ALTER TABLE station_people ADD CONSTRAINT station_people_source_check CHECK (source IN ('chat', 'admin', 'station'));

-- 2026-12-09: пин-код к номеру станции. Номер видят все, пин знает только сам человек.
-- Пин задаётся при первом вводе номера на станции; этим же номером и пином человек один раз
-- связывает записи станции со своим Telegram в «Пике». Забыл — администратор сбрасывает, пин задаётся заново.
-- Пять ошибок подряд закрывают номер на 15 минут, чтобы четыре цифры нельзя было перебрать.
CREATE TABLE IF NOT EXISTS station_pins (
  number integer PRIMARY KEY CHECK (number > 0),
  pin_hash text NOT NULL,
  failures integer NOT NULL DEFAULT 0,
  locked_until timestamptz,
  set_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
