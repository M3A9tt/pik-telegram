// Both queries supply scoped_batches with the batches included in their totals.
export const countContributionsSql = `
  SELECT b.counter_id, b.mode, b.closed_at IS NOT NULL AS batch_closed, COALESCE(source.actor,e.actor) AS actor, COALESCE(source.recorded_at, e.recorded_at) AS source_at,
    CASE e.kind WHEN 'unit' THEN 1 WHEN 'defect' THEN -1 ELSE 0 END AS good,
    (e.kind = 'defect')::int AS defects, (e.kind = 'close')::int AS closed
  FROM events e JOIN scoped_batches b ON b.id = e.batch_id
  LEFT JOIN events source ON source.id = e.item_id
  UNION ALL
  SELECT b.counter_id, b.mode, b.closed_at IS NOT NULL AS batch_closed, e.actor, e.source_at, e.good_delta, e.defects_delta, 0
  FROM count_correction_entries e JOIN count_corrections c ON c.id = e.correction_id
  JOIN scoped_batches b ON b.id = c.batch_id
`
