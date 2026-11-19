CREATE OR REPLACE FUNCTION assign_defect_number() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  candidate bigint;
  manual_number bigint;
  current_number bigint;
BEGIN
  -- Keep nextval and setval in order when several counters record defects together.
  PERFORM pg_advisory_xact_lock(741060119);
  SELECT max(number) INTO manual_number FROM defect_ticket_aliases WHERE number <= 9007199254740991;
  SELECT last_value INTO current_number FROM defect_report_number;
  IF manual_number >= current_number THEN
    PERFORM setval('defect_report_number', manual_number);
  END IF;

  LOOP
    candidate := nextval('defect_report_number');
    PERFORM pg_advisory_xact_lock(-candidate);
    EXIT WHEN NOT EXISTS (SELECT FROM defect_ticket_aliases WHERE number=candidate);
  END LOOP;
  NEW.defect_number := candidate;
  RETURN NEW;
END;
$$;
