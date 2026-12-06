-- Конечное изделие: входит в общий выпуск цеха (мониторы, панели). Промежуточные — только в детализации.
ALTER TABLE counters ADD COLUMN IF NOT EXISTS final_product boolean;
UPDATE counters c SET final_product = (c.name ~* '^(монитор|панел)' OR EXISTS (
  SELECT FROM zones z WHERE z.id = c.zone_id AND z.kind IN ('output', 'test'))) WHERE c.final_product IS NULL;
ALTER TABLE counters ALTER COLUMN final_product SET DEFAULT false;
ALTER TABLE counters ALTER COLUMN final_product SET NOT NULL;
