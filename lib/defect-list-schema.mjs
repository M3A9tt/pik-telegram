export const defectListSchema = `
LOCK TABLE events, count_corrections, defect_ticket_edits IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE defect_lists (
  key text PRIMARY KEY,
  name text NOT NULL,
  next_number bigint NOT NULL DEFAULT 1 CHECK (next_number > 0)
);
CREATE TABLE defect_counter_lists (
  counter_id uuid PRIMARY KEY REFERENCES counters(id),
  list_key text NOT NULL REFERENCES defect_lists(key)
);
CREATE TABLE defect_list_ranges (
  defect_number bigint PRIMARY KEY,
  first_unit integer NOT NULL,
  list_key text NOT NULL REFERENCES defect_lists(key),
  span int8range NOT NULL
);
CREATE INDEX defect_list_ranges_by_list ON defect_list_ranges (list_key);
CREATE INDEX defect_list_ranges_by_number ON defect_list_ranges USING gist (span);
CREATE TABLE defect_list_aliases (
  list_key text NOT NULL REFERENCES defect_lists(key),
  number bigint NOT NULL,
  defect_number bigint NOT NULL REFERENCES defect_list_ranges(defect_number),
  unit integer NOT NULL,
  PRIMARY KEY (list_key, number)
);
ALTER TABLE defect_ticket_edits ADD COLUMN list_number bigint;

CREATE FUNCTION pik_defect_list_key(label text) RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $list_key$
  SELECT translate(lower(label), 'АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ', 'абвгдеёжзийклмнопрстуфхцчшщъыьэюя')
$list_key$;

CREATE FUNCTION pik_counter_defect_list(counter uuid) RETURNS text LANGUAGE plpgsql AS $counter_list$
DECLARE
  list_name text;
  result text;
BEGIN
  SELECT list_key INTO result FROM defect_counter_lists WHERE counter_id=counter;
  IF FOUND THEN RETURN result; END IF;
  SELECT regexp_replace(btrim(translate(name,'‐‑‒–—−','------')), '[[:space:]]+', ' ', 'g')
  INTO list_name FROM counters WHERE id=counter;
  result := pik_defect_list_key(list_name);
  INSERT INTO defect_lists(key,name) VALUES(result,list_name) ON CONFLICT (key) DO NOTHING;
  INSERT INTO defect_counter_lists(counter_id,list_key) VALUES(counter,result) ON CONFLICT (counter_id) DO NOTHING;
  SELECT list_key INTO result FROM defect_counter_lists WHERE counter_id=counter;
  RETURN result;
END;
$counter_list$;

WITH sources AS (
  SELECT defect_number,batch_id FROM events WHERE defect_number IS NOT NULL
  UNION ALL
  SELECT defect_number,batch_id FROM count_corrections WHERE defect_number IS NOT NULL
), counts AS (
  SELECT s.defect_number,b.counter_id,
    sum(upper(r.span)-lower(r.span))::bigint AS size
  FROM sources s JOIN batches b ON b.id=s.batch_id
  JOIN defect_public_ranges r ON r.defect_number=s.defect_number
  GROUP BY s.defect_number,b.counter_id
), lists AS MATERIALIZED (
  SELECT counter_id,pik_counter_defect_list(counter_id) AS list_key
  FROM (SELECT DISTINCT counter_id FROM counts ORDER BY counter_id) counters_with_defects
), numbered AS (
  SELECT counts.*,lists.list_key,
    1+COALESCE(sum(size) OVER (PARTITION BY list_key ORDER BY defect_number
      ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0)::bigint AS first
  FROM counts JOIN lists USING (counter_id)
)
INSERT INTO defect_list_ranges(defect_number,first_unit,list_key,span)
SELECT defect_number,CASE WHEN size=1 THEN 0 ELSE 1 END,list_key,int8range(first,first+size)
FROM numbered;

UPDATE defect_lists l SET next_number=numbered.next
FROM (SELECT list_key,max(upper(span)) AS next FROM defect_list_ranges GROUP BY list_key) numbered
WHERE l.key=numbered.list_key;

CREATE FUNCTION pik_assign_defect_in_list() RETURNS trigger LANGUAGE plpgsql AS $assign$
DECLARE
  list_key text;
  first bigint;
  quantity integer;
BEGIN
  list_key := pik_counter_defect_list((SELECT counter_id FROM batches WHERE id=NEW.batch_id));
  IF TG_TABLE_NAME='events' THEN quantity := 1;
  ELSE quantity := (NEW.after_values->>'defects')::int-(NEW.before_values->>'defects')::int;
  END IF;
  UPDATE defect_lists SET next_number=next_number+quantity WHERE key=list_key
    RETURNING next_number-quantity INTO first;
  INSERT INTO defect_list_ranges(defect_number,first_unit,list_key,span)
    VALUES(NEW.defect_number,CASE WHEN quantity=1 THEN 0 ELSE 1 END,list_key,int8range(first,first+quantity));
  RETURN NEW;
END;
$assign$;

CREATE TRIGGER pik_assign_event_defect_in_list AFTER INSERT ON events
FOR EACH ROW WHEN (NEW.defect_number IS NOT NULL) EXECUTE FUNCTION pik_assign_defect_in_list();
CREATE TRIGGER pik_assign_correction_defect_in_list AFTER INSERT ON count_corrections
FOR EACH ROW WHEN (NEW.defect_number IS NOT NULL) EXECUTE FUNCTION pik_assign_defect_in_list();
`
