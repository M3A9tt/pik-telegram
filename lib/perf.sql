-- Производительность. Применяется при каждом migrate.
--
-- 1. JIT в Postgres компилирует «дорогие» по оценке запросы. Для коротких частых запросов приложения это
--    чистая потеря: на экране подсчёта JIT занимал ~110 мс из ~140. Отключаем для базы (и для роли — запасной путь).
DO $$ BEGIN
  EXECUTE format('ALTER DATABASE %I SET jit = off', current_database());
EXCEPTION WHEN insufficient_privilege THEN
  BEGIN EXECUTE 'ALTER ROLE CURRENT_USER SET jit = off'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;

-- 2. «Последняя штука партии» сортируется по -seq. Индекс по выражению подходит только этому запросу,
--    поэтому планировщик не уходит в глобальный индекс seq (на пустой партии это был обход всей таблицы событий).
CREATE INDEX IF NOT EXISTS events_batch_newest_unit ON events (batch_id, (-seq)) WHERE kind = 'unit';
-- Периодические итоги отбирают правки по времени источника.
CREATE INDEX IF NOT EXISTS count_correction_entries_source_at ON count_correction_entries (source_at);
