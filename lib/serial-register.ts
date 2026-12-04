import type { PoolClient } from 'pg'
import type { SerialRegisterEntry } from './types'

export async function serialRegister(db: Pick<PoolClient, 'query'>, viewerId: string, filters: {
  counter?: string; shift?: string; serial?: string; offset: number
}) {
  const { rows } = await db.query<SerialRegisterEntry>(`
    WITH shift_window AS (
      SELECT started_at, COALESCE(ended_at, statement_timestamp()) AS end_at
      FROM shifts WHERE id=$2 AND actor=$3
    ), entries AS (
      SELECT 'tap:' || u.id AS id,u.serial,u.recorded_at AS source_at,u.tapped_at AS at,b.counter_id,b.number AS batch,
        b.closed_at IS NULL AS "batchOpen",b.mode,u.actor,
        CASE WHEN fix.defects + (d.id IS NOT NULL)::int > 0 THEN COALESCE(w.status, 'defect') ELSE 'good' END AS status
      FROM events u
      JOIN batches b ON b.id=u.batch_id
      LEFT JOIN events d ON d.item_id=u.id AND d.kind='defect'
      CROSS JOIN LATERAL (
        SELECT COALESCE(sum(e.good_delta+e.defects_delta),0) AS total,COALESCE(sum(e.defects_delta),0) AS defects
        FROM count_correction_entries e WHERE e.source_id=u.id
      ) fix
      LEFT JOIN LATERAL (
        SELECT status FROM defect_workflow WHERE defect_number=d.defect_number AND unit=0 ORDER BY version DESC LIMIT 1
      ) w ON true
      WHERE u.kind='unit' AND u.serial IS NOT NULL AND b.deleted_at IS NULL AND fix.total>=0
        AND ($1::uuid IS NULL OR b.counter_id=$1)
      UNION ALL
      SELECT 'defect:' || p.defect_number || ':' || p.unit,p.serial,e.source_at,c.recorded_at,b.counter_id,b.number,
        b.closed_at IS NULL,b.mode,e.actor,COALESCE(w.status, 'defect')
      FROM defect_position_serials p
      JOIN count_corrections c ON c.defect_number=p.defect_number
      JOIN count_correction_entries e ON e.correction_id=c.id AND e.source_id=c.id AND e.defects_delta>0
      JOIN batches b ON b.id=c.batch_id
      LEFT JOIN LATERAL (
        SELECT status FROM defect_workflow WHERE defect_number=p.defect_number AND unit=p.unit ORDER BY version DESC LIMIT 1
      ) w ON true
      WHERE b.deleted_at IS NULL AND ($1::uuid IS NULL OR b.counter_id=$1)
        AND NOT EXISTS (SELECT 1 FROM defect_accounting_exclusions x
          WHERE x.defect_number=p.defect_number AND x.units @> p.unit::bigint AND NOT x.repaired)
    )
    SELECT e.id,e.serial,e.at,e.batch,e."batchOpen",e.mode,e.status,
      c.name AS counter,m.name AS operator
    FROM entries e JOIN counters c ON e.counter_id=c.id JOIN members m ON m.id=e.actor
    WHERE ($2::uuid IS NULL OR EXISTS (SELECT 1 FROM shift_window s
      WHERE e.source_at>=s.started_at AND e.source_at<s.end_at))
      AND ($4::text IS NULL OR upper(e.serial)=upper($4)
        OR ($4 ~ '^[0-9]{4}([0-9]{3})?$' AND right(e.serial,length($4))=$4))
    ORDER BY e.source_at DESC,e.id DESC LIMIT 31 OFFSET $5
  `, [filters.counter ?? null, filters.shift ?? null, viewerId, filters.serial ?? null, filters.offset])
  return { entries: rows.slice(0,30), more: rows.length>30 }
}
