-- Рабочий день цеха: смены закрываются сами, если к концу дня никто не откликнулся.
-- Применяется при каждом запуске migrate.mjs и не занимает номер в pik_migrations:
-- в рабочей базе номер 29 уже занят миграцией, которой нет в этом коде.
CREATE TABLE IF NOT EXISTS shift_schedule (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  starts time NOT NULL DEFAULT '09:00',
  ends time NOT NULL DEFAULT '18:00',
  CHECK (starts < ends)
);
INSERT INTO shift_schedule DEFAULT VALUES ON CONFLICT DO NOTHING;

-- Обед: один за смену. Не отметили до начала обеда + 5 минут — обед начинается сам.
ALTER TABLE shift_schedule ADD COLUMN IF NOT EXISTS lunch_starts time NOT NULL DEFAULT '13:00';
ALTER TABLE shift_schedule ADD COLUMN IF NOT EXISTS lunch_ends time NOT NULL DEFAULT '14:00';
ALTER TABLE shifts ADD COLUMN IF NOT EXISTS lunch_confirmed boolean NOT NULL DEFAULT false;

ALTER TABLE shifts ADD COLUMN IF NOT EXISTS planned_end timestamptz;
ALTER TABLE shifts ADD COLUMN IF NOT EXISTS closed_by_schedule boolean NOT NULL DEFAULT false;
ALTER TABLE shifts ADD COLUMN IF NOT EXISTS reminded_for timestamptz;

-- Конец смены по расписанию: конец рабочего дня по Москве; начатая позже — через длину рабочего дня.
CREATE OR REPLACE FUNCTION pik_planned_end(started timestamptz) RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN started < d.day_end THEN d.day_end ELSE started + (s.ends - s.starts) END
  FROM shift_schedule s,
    LATERAL (SELECT ((started AT TIME ZONE 'Europe/Moscow')::date + s.ends) AT TIME ZONE 'Europe/Moscow' AS day_end) d
$$;

UPDATE shifts SET planned_end = pik_planned_end(started_at) WHERE ended_at IS NULL AND planned_end IS NULL;
CREATE INDEX IF NOT EXISTS shifts_due ON shifts(planned_end) WHERE ended_at IS NULL;
