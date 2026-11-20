export const defectSerialsSchema = `
ALTER TABLE defect_ticket_edits ADD COLUMN serial text;
CREATE TABLE defect_position_serials (
  defect_number bigint NOT NULL REFERENCES defect_list_ranges(defect_number),
  unit integer NOT NULL CHECK (unit >= 0),
  counter_id uuid NOT NULL REFERENCES counters(id),
  serial text NOT NULL,
  PRIMARY KEY (defect_number,unit)
);
CREATE INDEX defect_position_serial_lookup ON defect_position_serials(counter_id,upper(serial));
`
