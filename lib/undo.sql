-- Отменённые тапы: запись о том, кто и когда отменил. Повторная отправка того же тапа (очередь без связи) не вернёт его.
CREATE TABLE IF NOT EXISTS undone_taps (
  id uuid PRIMARY KEY,
  actor text NOT NULL,
  batch_id uuid NOT NULL,
  serial text,
  tapped_at timestamptz NOT NULL,
  undone_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
