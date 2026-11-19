import { database } from './db'
import type { Summary } from './types'

export async function summary(filters: {
  counter?: string; actor?: string; from?: string; to?: string; offset: number
}): Promise<Omit<Summary, 'shifts'>> {
  const { counter, actor, from, to, offset } = filters
  const result = await database().query<{ data: Omit<Summary, 'shifts'> }>(`
    WITH scoped_batches AS (
      SELECT b.*, c.name FROM batches b JOIN counters c ON c.id = b.counter_id
      WHERE ($1::uuid IS NULL OR c.id = $1)
    ), totals AS (
      SELECT
        count(*) FILTER (WHERE e.kind = 'unit')::int AS total,
        count(*) FILTER (WHERE e.kind = 'defect')::int AS defects,
        count(*) FILTER (WHERE e.kind = 'close')::int AS closed
      FROM events e JOIN scoped_batches b ON b.id = e.batch_id
      LEFT JOIN events source ON source.id = e.item_id
      WHERE ($2::text IS NULL OR e.actor = $2)
        AND ($3::timestamptz IS NULL OR COALESCE(source.recorded_at, e.recorded_at) >= $3)
        AND ($4::timestamptz IS NULL OR COALESCE(source.recorded_at, e.recorded_at) < $4)
    ), history AS (
      SELECT b.id, b.number, b.label, b.target, b.name AS "counterName",
        b.closed_at AS "closedAt", b.closer_name AS "closerName", b.closer_job AS "closerJob",
        b.good, b.defects
      FROM scoped_batches b
      WHERE b.closed_at IS NOT NULL AND ($2::text IS NULL OR b.closed_by = $2)
        AND ($3::timestamptz IS NULL OR b.closed_at >= $3)
        AND ($4::timestamptz IS NULL OR b.closed_at < $4)
      ORDER BY b.closed_at DESC, b.id DESC LIMIT 31 OFFSET $5
    ), open_batches AS (
      SELECT b.id, b.name, b.number, b.label, b.target, b.good, b.defects
      FROM scoped_batches b
      WHERE b.closed_at IS NULL AND b.target IS NOT NULL ORDER BY b.name, b.id
    )
    SELECT json_build_object(
      'total', total, 'good', total - defects, 'defects', defects, 'closed', closed,
      'batches', COALESCE((SELECT json_agg(h ORDER BY h."closedAt" DESC, h.id DESC) FROM (SELECT * FROM history LIMIT 30) h), '[]'::json),
      'open', COALESCE((SELECT json_agg(o ORDER BY o.name, o.id) FROM open_batches o), '[]'::json),
      'more', (SELECT count(*) > 30 FROM history)
    ) AS data FROM totals
  `, [counter ?? null, actor ?? null, from ?? null, to ?? null, offset])
  return result.rows[0].data
}
