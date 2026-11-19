LOCK TABLE events, count_corrections, defect_ticket_aliases, defect_ticket_edits IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE defect_public_ranges (
  defect_number bigint NOT NULL,
  first_unit integer NOT NULL,
  span int8range NOT NULL,
  PRIMARY KEY (defect_number, first_unit),
  EXCLUDE USING gist (span WITH &&)
);
CREATE INDEX defect_public_ranges_start ON defect_public_ranges ((lower(span)));

CREATE TABLE defect_public_aliases (
  number bigint PRIMARY KEY,
  defect_number bigint NOT NULL,
  unit integer NOT NULL
);
CREATE TABLE defect_public_cursor (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  next_number bigint NOT NULL CHECK (next_number > 0)
);
INSERT INTO defect_public_cursor (next_number) VALUES (11);
ALTER TABLE defect_ticket_edits ADD COLUMN public_number bigint;
CREATE INDEX events_latest_batch_unit ON events(batch_id,seq DESC) WHERE kind='unit';

CREATE TEMP TABLE pik_defect_sources ON COMMIT DROP AS
SELECT defect_number,1 AS qty FROM events WHERE defect_number IS NOT NULL
UNION ALL
SELECT c.defect_number,e.defects_delta
FROM count_corrections c JOIN count_correction_entries e ON e.correction_id=c.id AND e.source_id=c.id
WHERE c.defect_number IS NOT NULL AND e.defects_delta > 0;

-- Keep the base numbers of manually renamed tickets before assigning displaced numbers.
WITH latest AS (
  SELECT DISTINCT ON (defect_number,unit) defect_number,unit,code,edited_at
  FROM defect_ticket_edits ORDER BY defect_number,unit,revision DESC
), desired AS (
  SELECT l.*,substring(code FROM '^Б-([0-9]+)')::bigint AS number
  FROM latest l JOIN pik_defect_sources s USING (defect_number)
  WHERE code IS NOT NULL AND (CASE WHEN s.qty=1 THEN l.unit=0 ELSE l.unit BETWEEN 1 AND s.qty END)
)
INSERT INTO defect_public_ranges
SELECT DISTINCT ON (number) defect_number,unit,int8range(number,number+1)
FROM desired WHERE number BETWEEN 1 AND 9007199254740991 AND number<>11
ORDER BY number,(code='Б-'||number) DESC,edited_at DESC,defect_number,unit;

INSERT INTO defect_public_ranges
SELECT s.defect_number,0,int8range(s.defect_number,s.defect_number+1)
FROM pik_defect_sources s
WHERE s.qty=1 AND s.defect_number<>11
  AND NOT EXISTS (SELECT FROM defect_public_ranges r WHERE r.defect_number=s.defect_number OR r.span @> s.defect_number);

-- Allocate remaining old tickets in ranges without expanding large historical entries.
WITH cuts AS (
  SELECT s.defect_number,s.qty,cut.position,
    lead(cut.position) OVER (PARTITION BY s.defect_number ORDER BY cut.position) AS next_position
  FROM pik_defect_sources s CROSS JOIN LATERAL (
    SELECT 0::bigint AS position
    UNION ALL SELECT s.qty::bigint+1
    UNION ALL SELECT CASE WHEN s.qty=1 THEN 1 ELSE first_unit END
      FROM defect_public_ranges r WHERE r.defect_number=s.defect_number
  ) cut
), gaps AS (
  SELECT defect_number,CASE WHEN qty=1 THEN 0 ELSE position::int+1 END AS first_unit,
    next_position-position-1 AS size
  FROM cuts WHERE next_position>position+1
), offsets AS (
  SELECT *,GREATEST(12,COALESCE((SELECT max(upper(span)) FROM defect_public_ranges),12)) +
    COALESCE(sum(size) OVER (ORDER BY defect_number,first_unit ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0)::bigint AS start
  FROM gaps
)
INSERT INTO defect_public_ranges
SELECT defect_number,first_unit,int8range(start,start+size) FROM offsets;

CREATE OR REPLACE FUNCTION assign_defect_number() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  candidate bigint;
  occupied_end bigint;
  next_occupied bigint;
  available bigint;
  quantity integer;
  assigned integer := 0;
BEGIN
  NEW.defect_number := nextval('defect_report_number');
  IF TG_TABLE_NAME='events' THEN quantity := 1;
  ELSE quantity := (NEW.after_values->>'defects')::int-(NEW.before_values->>'defects')::int;
  END IF;

  SELECT next_number INTO candidate FROM defect_public_cursor FOR UPDATE;
  WHILE assigned < quantity LOOP
    SELECT upper(span) INTO occupied_end FROM defect_public_ranges WHERE span @> candidate;
    IF occupied_end IS NOT NULL THEN
      candidate := occupied_end;
      CONTINUE;
    END IF;
    IF EXISTS (SELECT FROM defect_public_aliases WHERE number=candidate) THEN
      candidate := candidate+1;
      CONTINUE;
    END IF;
    SELECT LEAST(
      (SELECT lower(span) FROM defect_public_ranges WHERE lower(span)>candidate ORDER BY lower(span) LIMIT 1),
      (SELECT number FROM defect_public_aliases WHERE number>candidate ORDER BY number LIMIT 1)
    ) INTO next_occupied;
    available := LEAST((quantity-assigned)::bigint,next_occupied-candidate);
    INSERT INTO defect_public_ranges VALUES (
      NEW.defect_number,CASE WHEN quantity=1 THEN 0 ELSE assigned+1 END,int8range(candidate,candidate+available)
    );
    assigned := assigned+available::int;
    candidate := candidate+available;
  END LOOP;
  UPDATE defect_public_cursor SET next_number=candidate;
  RETURN NEW;
END;
$$;
