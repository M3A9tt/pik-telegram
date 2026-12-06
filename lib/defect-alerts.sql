-- Сигнал мастеру о браке выше обычного: не чаще раза в день на счётчик. Применяется при каждом migrate.
CREATE TABLE IF NOT EXISTS defect_alerts (
  day date NOT NULL,
  counter_id uuid NOT NULL REFERENCES counters(id),
  sent_at timestamptz NOT NULL DEFAULT now(),
  defects int NOT NULL,
  total int NOT NULL,
  usual numeric NOT NULL,
  PRIMARY KEY (day, counter_id)
);
