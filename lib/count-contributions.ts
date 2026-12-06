/**
 * Вклад в подсчёт: нажатия, брак, закрытия и правки, с автором и временем (source_at).
 * Запросы подставляют scoped_batches — партии, которые входят в итог.
 *
 * since — SQL-выражение нижней границы периода. Если задано, события отбираются по индексу recorded_at
 * ещё до объединения, а не после: без этого итоги смены и дня пересчитывались по всей истории счётчика
 * (на полугоде данных — в 15–20 раз дольше). Граница безопасна: source_at события не позже его recorded_at
 * (брак записывается после своей штуки), поэтому source_at >= since влечёт recorded_at >= since.
 */
export function contributionsSql(since?: string) {
  return `
  SELECT b.counter_id, b.mode, b.closed_at IS NOT NULL AS batch_closed, COALESCE(source.actor,e.actor) AS actor, COALESCE(source.recorded_at, e.recorded_at) AS source_at,
    CASE e.kind WHEN 'unit' THEN 1 WHEN 'defect' THEN -1 ELSE 0 END AS good,
    (e.kind = 'defect')::int AS defects, (e.kind = 'close')::int AS closed, false AS manual
  FROM events e JOIN scoped_batches b ON b.id = e.batch_id
  LEFT JOIN events source ON source.id = e.item_id
  ${since ? `WHERE e.recorded_at >= ${since}` : ''}
  UNION ALL
  SELECT b.counter_id, b.mode, b.closed_at IS NOT NULL AS batch_closed, e.actor, e.source_at, e.good_delta, e.defects_delta, 0,
    -- «Внесён готовый подсчёт» и партии целиком — то, что считали на листке и перенесли.
    c.action = 'add' AS manual
  FROM count_correction_entries e JOIN count_corrections c ON c.id = e.correction_id
  JOIN scoped_batches b ON b.id = c.batch_id
  ${since ? `WHERE e.source_at >= ${since}` : ''}
`
}

