-- Ещё причины брака одной штуки: на мониторе бывает сразу несколько дефектов.
-- Первая причина остаётся в events.defect_subject/defect_detail, здесь — вторая и дальше. Применяется при каждом migrate.
CREATE TABLE IF NOT EXISTS defect_reasons (
  defect_number bigint NOT NULL,
  position smallint NOT NULL CHECK (position BETWEEN 1 AND 5),
  subject text NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 80),
  detail text NOT NULL CHECK (char_length(detail) BETWEEN 1 AND 300),
  PRIMARY KEY (defect_number, position)
);
