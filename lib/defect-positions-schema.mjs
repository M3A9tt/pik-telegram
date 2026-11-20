export const monitorDefectPositions = `
INSERT INTO defect_list_positions (list_key, number, defect_number, unit)
SELECT r.list_key, 8-n, r.defect_number, r.first_unit+(n-2)::integer
FROM defect_list_ranges r JOIN count_corrections c ON c.defect_number=r.defect_number
CROSS JOIN generate_series(2::bigint,6) AS n
WHERE r.list_key=pik_defect_list_key('Мониторы') AND r.span=int8range(2,7)
ON CONFLICT DO NOTHING RETURNING number;
`

export const defectPositionsSchema = `
CREATE TABLE defect_list_positions (
  list_key text NOT NULL REFERENCES defect_lists(key),
  number bigint NOT NULL CHECK (number > 0),
  defect_number bigint NOT NULL REFERENCES defect_list_ranges(defect_number),
  unit integer NOT NULL CHECK (unit >= 0),
  PRIMARY KEY (list_key, number),
  UNIQUE (defect_number, unit)
);
${monitorDefectPositions}
`
