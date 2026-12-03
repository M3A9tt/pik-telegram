-- PostgreSQL. Run against a read-only connection. Dates are in UTC.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL statement_timeout = '10s';

WITH edits AS (
  SELECT c.action, w.id IS NOT NULL AS repair,
    COALESCE(c.operation_summary->'before', c.before_values) AS b,
    COALESCE(c.operation_summary->'after', c.after_values) AS a
  FROM count_corrections c
  LEFT JOIN defect_workflow w ON w.id = c.id AND w.status = 'good'
  WHERE c.operation_parent IS NULL
    AND c.recorded_at >= DATE '2026-11-19' AND c.recorded_at < DATE '2026-12-04'
), deltas AS (
  SELECT action, repair,
    (a->>'good')::bigint + (a->>'defects')::bigint
      - (b->>'good')::bigint - (b->>'defects')::bigint AS delta
  FROM edits
)
SELECT action, repair, count(*) AS operations,
  count(*) FILTER (WHERE delta < 0) AS reduced_total,
  count(*) FILTER (WHERE delta = -1) AS reduced_by_one
FROM deltas GROUP BY action, repair ORDER BY action, repair;

SELECT (recorded_at AT TIME ZONE 'UTC')::date AS day,
  count(*) AS events, count(*) FILTER (WHERE kind = 'unit') AS taps,
  count(*) FILTER (WHERE recorded_at - tapped_at > interval '5 minutes') AS delayed
FROM events
WHERE recorded_at >= DATE '2026-11-19' AND recorded_at < DATE '2026-12-04'
GROUP BY 1 ORDER BY 1;

-- Current stored quantities in batches closed during the period.
SELECT count(*) AS closed,
  count(*) FILTER (WHERE good + defects < target) AS below_target
FROM batches
WHERE mode = 'batch' AND deleted_at IS NULL
  AND closed_at >= DATE '2026-11-19' AND closed_at < DATE '2026-12-04';

SELECT count(*) AS started,
  count(ended_at) AS completed,
  count(*) FILTER (WHERE ended_at - started_at > interval '24 hours') AS completed_over_24h,
  count(*) FILTER (WHERE ended_at IS NULL AND now() - started_at > interval '24 hours') AS open_over_24h
FROM shifts
WHERE started_at >= DATE '2026-11-19' AND started_at < DATE '2026-12-04';
COMMIT;
