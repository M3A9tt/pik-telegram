import { database } from './db'
import type { Member, Summary } from './types'

export async function summary(filters: {
  counter?: string; actor?: string; from?: string; to?: string; offset: number; detail?: 'defects'
}, viewer: Member): Promise<Omit<Summary, 'shifts'>> {
  const { counter, actor, from, to, offset } = filters
  const result = await database().query<{ data: Omit<Summary, 'shifts'> }>(`
    WITH scoped_batches AS (
      SELECT b.*, c.name FROM batches b JOIN counters c ON c.id = b.counter_id
      WHERE b.deleted_at IS NULL AND ($1::uuid IS NULL OR c.id = $1)
        AND ($6::boolean OR c.owner_id IS NULL OR c.owner_id = $7)
    ), contributions AS (
      SELECT b.mode, b.closed_at IS NOT NULL AS batch_closed, e.actor, COALESCE(source.recorded_at, e.recorded_at) AS source_at,
        CASE e.kind WHEN 'unit' THEN 1 WHEN 'defect' THEN -1 ELSE 0 END AS good,
        (e.kind = 'defect')::int AS defects, (e.kind = 'close')::int AS closed
      FROM events e JOIN scoped_batches b ON b.id = e.batch_id
      LEFT JOIN events source ON source.id = e.item_id
      UNION ALL
      SELECT b.mode, b.closed_at IS NOT NULL AS batch_closed, e.actor, e.source_at, e.good_delta, e.defects_delta, 0
      FROM count_correction_entries e JOIN count_corrections c ON c.id = e.correction_id
      JOIN scoped_batches b ON b.id = c.batch_id
    ), totals AS (
      SELECT COALESCE(sum(good) FILTER (WHERE mode <> 'set'), 0) AS good,
        COALESCE(sum(defects) FILTER (WHERE mode <> 'set'), 0) AS defects,
        COALESCE(sum(good) FILTER (WHERE mode = 'set'), 0) AS sets_good,
        COALESCE(sum(defects) FILTER (WHERE mode = 'set'), 0) AS sets_defects,
        COALESCE(sum(closed), 0) AS closed,
        COALESCE(sum(good) FILTER (WHERE mode = 'batch' AND batch_closed), 0) AS batch_closed,
        COALESCE(sum(good) FILTER (WHERE mode = 'batch' AND NOT batch_closed), 0) AS batch_open
      FROM contributions
      WHERE ($2::text IS NULL OR actor = $2)
        AND ($3::timestamptz IS NULL OR source_at >= $3)
        AND ($4::timestamptz IS NULL OR source_at < $4)
    ), history AS (
      SELECT b.id, b.number, b.label, b.target, b.name AS "counterName",
        b.closed_at AS "closedAt", b.closer_name AS "closerName", b.closer_job AS "closerJob",
        b.good, b.defects, b.mode_version AS "modeVersion"
      FROM scoped_batches b
      WHERE b.closed_at IS NOT NULL AND ($2::text IS NULL OR b.closed_by = $2)
        AND ($3::timestamptz IS NULL OR b.closed_at >= $3)
        AND ($4::timestamptz IS NULL OR b.closed_at < $4)
      ORDER BY b.closed_at DESC, b.id DESC LIMIT 31 OFFSET $5
    ), open_batches AS (
      SELECT b.id, b.name, b.number, b.label, b.target, b.good, b.defects, b.mode, b.mode_version AS "modeVersion"
      FROM scoped_batches b
      WHERE b.closed_at IS NULL AND b.target IS NOT NULL ORDER BY b.name, b.id
    ), defect_sources AS (
      SELECT d.id,d.item_id AS source_id,d.actor,d.recorded_at AS at,
        d.defect_subject AS subject,d.defect_detail AS detail,d.batch_id,1 AS quantity
      FROM events d JOIN scoped_batches b ON b.id = d.batch_id
      WHERE $8::boolean AND d.kind = 'defect'
      UNION ALL
      SELECT c.id,e.source_id,e.actor,c.recorded_at,c.defect_subject,c.defect_detail,c.batch_id,e.defects_delta
      FROM count_correction_entries e JOIN count_corrections c ON c.id = e.correction_id
      JOIN scoped_batches b ON b.id = c.batch_id
      WHERE $8::boolean AND e.defects_delta > 0
    ), defect_report AS (
      SELECT d.id,d.at,d.subject,d.detail,m.name AS "memberName",b.name AS "counterName",b.number,b.label,b.mode,
        d.quantity + COALESCE(removed.delta,0) AS quantity
      FROM defect_sources d JOIN scoped_batches b ON b.id = d.batch_id JOIN members m ON m.id = d.actor
      LEFT JOIN LATERAL (SELECT sum(e.defects_delta) AS delta FROM count_correction_entries e
        WHERE e.source_id = d.source_id AND e.defects_delta < 0) removed ON true
      WHERE ($2::text IS NULL OR d.actor = $2)
        AND ($3::timestamptz IS NULL OR d.at >= $3)
        AND ($4::timestamptz IS NULL OR d.at < $4)
        AND d.quantity + COALESCE(removed.delta,0) > 0
      ORDER BY d.at DESC,d.id DESC LIMIT 31 OFFSET $5
    )
    SELECT json_build_object(
      'total', good + defects, 'good', good, 'defects', defects, 'closed', closed,
      'batchTotals', json_build_object('good', batch_open + batch_closed, 'open', batch_open, 'closed', batch_closed),
      'defectReports', COALESCE((SELECT json_agg(d ORDER BY d.at DESC,d.id DESC) FROM (SELECT * FROM defect_report LIMIT 30) d), '[]'::json),
      'defectMore', (SELECT count(*) > 30 FROM defect_report),
      'sets', json_build_object('total', sets_good + sets_defects, 'good', sets_good, 'defects', sets_defects),
      'batches', COALESCE((SELECT json_agg(h ORDER BY h."closedAt" DESC, h.id DESC) FROM (SELECT * FROM history LIMIT 30) h), '[]'::json),
      'open', COALESCE((SELECT json_agg(o ORDER BY o.name, o.id) FROM open_batches o), '[]'::json),
      'more', (SELECT count(*) > 30 FROM history)
    ) AS data FROM totals
  `, [counter ?? null, actor ?? null, from ?? null, to ?? null, offset, viewer.role === 'admin', viewer.role === 'operator' ? viewer.id : null, filters.detail === 'defects'])
  return result.rows[0].data
}
