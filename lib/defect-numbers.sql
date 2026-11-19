CREATE SEQUENCE defect_report_number;

ALTER TABLE events ADD COLUMN defect_number bigint;
ALTER TABLE count_corrections ADD COLUMN defect_number bigint;

UPDATE events SET defect_number = nextval('defect_report_number') WHERE kind = 'defect';
UPDATE count_corrections SET defect_number = nextval('defect_report_number')
WHERE (after_values->>'defects')::bigint > (before_values->>'defects')::bigint;

CREATE UNIQUE INDEX events_defect_number ON events(defect_number) WHERE defect_number IS NOT NULL;
CREATE UNIQUE INDEX corrections_defect_number ON count_corrections(defect_number) WHERE defect_number IS NOT NULL;

CREATE FUNCTION assign_defect_number() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.defect_number := nextval('defect_report_number');
  RETURN NEW;
END;
$$;

CREATE TRIGGER assign_event_defect_number BEFORE INSERT ON events
FOR EACH ROW WHEN (NEW.kind = 'defect') EXECUTE FUNCTION assign_defect_number();

CREATE TRIGGER assign_correction_defect_number BEFORE INSERT ON count_corrections
FOR EACH ROW WHEN ((NEW.after_values->>'defects')::bigint > (NEW.before_values->>'defects')::bigint)
EXECUTE FUNCTION assign_defect_number();
