export const repairSchema = `
ALTER TABLE batches DROP CONSTRAINT IF EXISTS good_within_open_target;

CREATE TABLE IF NOT EXISTS defect_workflow (
  id uuid PRIMARY KEY,
  defect_number bigint NOT NULL,
  unit integer NOT NULL,
  version integer NOT NULL,
  status text NOT NULL CHECK (status IN ('repair','inspection','good','scrapped')),
  assignee text NOT NULL REFERENCES members(id),
  actor text NOT NULL REFERENCES members(id),
  comment text NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(defect_number,unit,version)
);
CREATE INDEX IF NOT EXISTS defect_workflow_recorded ON defect_workflow(actor,at);
DO $repair$
BEGIN
  IF to_regclass('defect_accounting_exclusions') IS NOT NULL THEN
    RETURN;
  END IF;

  CREATE TABLE defect_accounting_exclusions (
    defect_number bigint NOT NULL,
    units int8range NOT NULL,
    repaired boolean NOT NULL DEFAULT false,
    PRIMARY KEY(defect_number,units)
  );
  -- Historical count reductions removed the last available ordinals of each source.
  WITH sources AS (
    SELECT defect_number,item_id AS source_id,1 AS quantity FROM events WHERE kind='defect'
    UNION ALL
    SELECT c.defect_number,c.id,e.defects_delta FROM count_corrections c
    JOIN count_correction_entries e ON e.correction_id=c.id AND e.source_id=c.id WHERE e.defects_delta>0
  ), reductions AS (
    SELECT s.defect_number,s.quantity,LEAST(s.quantity,-SUM(r.defects_delta)) AS removed
    FROM sources s JOIN count_correction_entries r ON r.source_id=s.source_id AND r.defects_delta<0
    GROUP BY s.defect_number,s.quantity
  )
  INSERT INTO defect_accounting_exclusions(defect_number,units)
  SELECT defect_number,CASE WHEN quantity=1 THEN int8range(0,1) ELSE int8range(quantity-removed+1,quantity::bigint+1) END
  FROM reductions WHERE removed>0 AND defect_number IS NOT NULL;
END;
$repair$;
`
