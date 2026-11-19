ALTER TABLE batches ADD COLUMN good integer NOT NULL DEFAULT 0 CHECK (good >= 0);
ALTER TABLE batches ADD COLUMN defects integer NOT NULL DEFAULT 0 CHECK (defects >= 0);

UPDATE batches b SET good = counts.good, defects = counts.defects
FROM (
  SELECT batch_id,
    (count(*) FILTER (WHERE kind = 'unit') - count(*) FILTER (WHERE kind = 'defect'))::int AS good,
    (count(*) FILTER (WHERE kind = 'defect'))::int AS defects
  FROM events GROUP BY batch_id
) counts WHERE b.id = counts.batch_id;

ALTER TABLE batches ADD CONSTRAINT good_within_target CHECK (good <= target);
CREATE INDEX events_actor_timer ON events(actor, kind, seq DESC) INCLUDE (batch_id, tapped_at);
