-- Позиции цеха. Как и рабочий день, применяется при каждом migrate без номера.
-- kind: что считается на позиции. В итог цеха («готово») входят только output и test,
-- поэтому панели малого конвейера (pretest) не считаются дважды — их итог даёт «Тест».
CREATE TABLE IF NOT EXISTS zones (
  id text PRIMARY KEY,
  code text NOT NULL UNIQUE CHECK (char_length(code) BETWEEN 1 AND 6),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  kind text NOT NULL CHECK (kind IN ('intake','blanks','output','pretest','test','packing','repair','other')),
  repair_zone text REFERENCES zones(id),
  position integer NOT NULL DEFAULT 0,
  archived boolean NOT NULL DEFAULT false
);
INSERT INTO zones (id, code, name, kind, position) VALUES
  ('gate', 'ШЛ', 'Шлюз', 'intake', 10),
  ('blanks', 'ЗГ', 'Зона заготовок', 'blanks', 20),
  ('big-repair', 'БК·Р', 'Ремонт · большой', 'repair', 31),
  ('big', 'БК', 'Большой конвейер', 'output', 30),
  ('small-repair', 'МК·Р', 'Ремонт · малый', 'repair', 41),
  ('small', 'МК', 'Малый конвейер', 'pretest', 40),
  ('test', 'ТС', 'Тест', 'test', 50),
  ('grey', 'СЗ', 'Серая зона', 'packing', 60)
ON CONFLICT DO NOTHING;
-- Брак конвейеров — в их ремонт; брак Теста — в ремонт малого конвейера.
UPDATE zones SET repair_zone = 'big-repair' WHERE id = 'big' AND repair_zone IS NULL;
UPDATE zones SET repair_zone = 'small-repair' WHERE id IN ('small', 'test') AND repair_zone IS NULL;

ALTER TABLE counters ADD COLUMN IF NOT EXISTS zone_id text REFERENCES zones(id);
ALTER TABLE shifts ADD COLUMN IF NOT EXISTS zone_id text REFERENCES zones(id);
CREATE TABLE IF NOT EXISTS shift_zones (
  shift_id uuid NOT NULL REFERENCES shifts(id),
  zone_id text NOT NULL REFERENCES zones(id),
  started_at timestamptz NOT NULL,
  PRIMARY KEY (shift_id, started_at)
);
CREATE INDEX IF NOT EXISTS counters_zone ON counters(zone_id);

-- Путь до палета: годные со счётчиков позиции сразу ждут палета на позиции pallet_zone (например, Тест → Серая зона).
-- Настраивает администратор. Значение по умолчанию ставится один раз — когда колонки ещё нет; потом правки не перетираются.
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM information_schema.columns WHERE table_name='zones' AND column_name='pallet_zone') THEN
    ALTER TABLE zones ADD COLUMN pallet_zone text REFERENCES zones(id);
    UPDATE zones SET pallet_zone='grey' WHERE kind='test' AND EXISTS (SELECT FROM zones g WHERE g.id='grey');
  END IF;
END $$;

-- Коробки: годные складывают в коробку (сколько влезло — 5…30), коробки — на палет. Включается у позиции флагом boxes.
CREATE TABLE IF NOT EXISTS boxes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  counter_id uuid NOT NULL REFERENCES counters(id),
  created_by text NOT NULL REFERENCES members(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  pallet_id uuid REFERENCES pallets(id),
  released_at timestamptz
);
CREATE TABLE IF NOT EXISTS box_items (
  box_id uuid NOT NULL REFERENCES boxes(id),
  item_id uuid NOT NULL,
  released_at timestamptz,
  PRIMARY KEY (box_id, item_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS box_items_active_item ON box_items(item_id) WHERE released_at IS NULL;
CREATE INDEX IF NOT EXISTS boxes_ready ON boxes(counter_id) WHERE released_at IS NULL AND pallet_id IS NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM information_schema.columns WHERE table_name='zones' AND column_name='boxes') THEN
    ALTER TABLE zones ADD COLUMN boxes boolean NOT NULL DEFAULT false;
    UPDATE zones SET boxes=true WHERE pallet_zone IS NOT NULL;
  END IF;
END $$;
