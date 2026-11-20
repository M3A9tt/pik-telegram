import type { PoolClient } from 'pg'
import { HttpError } from './db'

export async function removeDefectOrdinals(db: PoolClient, correctionId: string) {
  // Preserve per-ticket identity even when repair has already returned an earlier ordinal.
  const { rows } = await db.query<{ requested: number; removed: string }>(`
    WITH starts AS (
      SELECT e.defects_delta, COALESCE(d.defect_number,c.defect_number) AS number,
        CASE WHEN d.id IS NOT NULL OR original.defects_delta=1 THEN int8range(0,1)
          ELSE int8range(1,original.defects_delta::bigint+1) END AS all_units
      FROM count_correction_entries e
      LEFT JOIN events d ON d.item_id=e.source_id AND d.kind='defect'
      LEFT JOIN count_corrections c ON c.id=e.source_id
      LEFT JOIN count_correction_entries original ON original.correction_id=c.id AND original.source_id=c.id
      WHERE e.correction_id=$1 AND e.defects_delta<0
    ), available AS (
      SELECT s.*,r.available FROM starts s CROSS JOIN LATERAL (
        SELECT unnest(int8multirange(s.all_units)-COALESCE(range_agg(x.units),'{}'::int8multirange)) AS available
        FROM defect_accounting_exclusions x WHERE x.defect_number=s.number
      ) r WHERE s.number IS NOT NULL
    ), portions AS (
      SELECT number,upper(available) AS hi,
        LEAST(upper(available)-lower(available),GREATEST(0,-defects_delta-
          COALESCE(sum(upper(available)-lower(available)) OVER (
            PARTITION BY number ORDER BY lower(available) DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0)))::bigint AS used
      FROM available
    ), saved AS (
      INSERT INTO defect_accounting_exclusions(defect_number,units) SELECT number,int8range(hi-used,hi) FROM portions WHERE used>0
      RETURNING units
    )
    SELECT COALESCE((SELECT -sum(defects_delta) FROM starts),0)::int AS requested,
      COALESCE((SELECT sum(upper(units)-lower(units)) FROM saved),0) AS removed
  `, [correctionId])
  if (rows[0].requested !== Number(rows[0].removed)) {
    throw new HttpError(409, 'Изменилось состояние единиц брака. Обновите подсчёт.')
  }
}
