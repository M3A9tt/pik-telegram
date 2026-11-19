ALTER TABLE defect_ticket_edits ADD COLUMN code text;

CREATE TABLE defect_ticket_aliases (
  number bigint NOT NULL CHECK (number > 0),
  number_unit integer NOT NULL CHECK (number_unit >= 0),
  defect_number bigint NOT NULL,
  unit integer NOT NULL CHECK (unit >= 0),
  PRIMARY KEY (number, number_unit)
);

CREATE OR REPLACE FUNCTION assign_defect_number() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE candidate bigint;
BEGIN
  LOOP
    candidate := nextval('defect_report_number');
    PERFORM pg_advisory_xact_lock(-candidate);
    EXIT WHEN NOT EXISTS (SELECT FROM defect_ticket_aliases WHERE number=candidate);
  END LOOP;
  NEW.defect_number := candidate;
  RETURN NEW;
END;
$$;
