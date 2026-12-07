import { contributionsSql } from './count-contributions'
import { database } from './db'
import { defectSummary } from './defects'
import type { Member, Summary } from './types'

export async function summary(filters: {
  counter?: string; defectBatch?: string; actor?: string; from?: string; to?: string; offset: number; detail?: 'defects' | 'corrections'; repairZone?: string; allDefects?: boolean
}, viewer: Member): Promise<Omit<Summary, 'shifts'>> {
  const { counter, actor, from, to, offset } = filters
  const [result, reports] = await Promise.all([database().query<{ data: Omit<Summary, 'shifts' | 'defectReports' | 'defectMore'> }>(`
    WITH scoped_batches AS (
      SELECT b.*, c.name FROM batches b JOIN counters c ON c.id = b.counter_id
      WHERE b.deleted_at IS NULL AND ($1::uuid IS NULL OR c.id = $1)
    ), contributions AS (
      ${contributionsSql(from ? '$3::timestamptz' : undefined)}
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
      SELECT b.id, b.counter_id AS "counterId", b.number, b.label, b.target, b.name AS "counterName",
        b.closed_at AS "closedAt", b.closer_name AS "closerName", b.closer_job AS "closerJob",
        b.good, b.defects, b.mode_version AS "modeVersion", b.close_defect_note AS "closeDefectNote"
      FROM scoped_batches b
      WHERE b.closed_at IS NOT NULL AND ($2::text IS NULL OR b.closed_by = $2)
        AND ($3::timestamptz IS NULL OR b.closed_at >= $3)
        AND ($4::timestamptz IS NULL OR b.closed_at < $4)
      ORDER BY b.closed_at DESC, b.id DESC LIMIT 31 OFFSET $5
    ), open_batches AS (
      SELECT b.id, b.counter_id AS "counterId", b.name, b.number, b.label, b.target, b.good, b.defects, b.mode, b.mode_version AS "modeVersion"
      FROM scoped_batches b
      WHERE b.closed_at IS NULL AND b.target IS NOT NULL ORDER BY b.name, b.id
    )
    SELECT json_build_object(
      'total', good + defects, 'good', good, 'defects', defects, 'closed', closed,
      'batchTotals', json_build_object('good', batch_open + batch_closed, 'open', batch_open, 'closed', batch_closed),
      'sets', json_build_object('total', sets_good + sets_defects, 'good', sets_good, 'defects', sets_defects),
      'batches', COALESCE((SELECT json_agg(h ORDER BY h."closedAt" DESC, h.id DESC) FROM (SELECT * FROM history LIMIT 30) h), '[]'::json),
      'open', COALESCE((SELECT json_agg(o ORDER BY o.name, o.id) FROM open_batches o), '[]'::json),
      'more', (SELECT count(*) > 30 FROM history)
    ) AS data FROM totals
  `, [counter ?? null, actor ?? null, from ?? null, to ?? null, offset]), filters.detail === 'defects' ? defectSummary(viewer, filters) : { defectReports: [], defectMore: false }])
  return { ...result.rows[0].data, ...reports }
}
