import type { Pool } from 'pg'
import { countContributionsSql } from './count-contributions'
import type { WorkshopReport } from './types'

export async function workshopReport(db: Pool, input: { from: string; to: string; counter?: string }) {
  const { rows: [result] } = await db.query<{ report: WorkshopReport }>(`
    WITH scoped_batches AS (
      SELECT id,counter_id,mode,closed_at FROM batches
      WHERE deleted_at IS NULL AND ($3::uuid IS NULL OR counter_id=$3)
    ), contributions AS (
      ${countContributionsSql}
    ), rolled AS (
      SELECT counter_id,actor,
        coalesce(sum(good) FILTER (WHERE mode <> 'set'),0) AS good,
        coalesce(sum(defects) FILTER (WHERE mode <> 'set'),0) AS defects,
        coalesce(sum(good) FILTER (WHERE mode = 'set'),0) AS "setsGood",
        coalesce(sum(defects) FILTER (WHERE mode = 'set'),0) AS "setsDefects",
        coalesce(sum(closed),0) AS closed
      FROM contributions
      WHERE source_at >= $1 AND source_at < $2
      GROUP BY GROUPING SETS ((), (counter_id), (actor))
    ), active AS (
      SELECT s.actor AS id,s.name,s.job,s.started_at AS "startedAt",rest.started_at AS "onBreakSince",s.zone_id AS "zoneId"
      FROM shifts s JOIN members m ON m.id=s.actor AND m.active
      LEFT JOIN shift_breaks rest ON rest.shift_id=s.id AND rest.ended_at IS NULL
      WHERE s.ended_at IS NULL
    ), zoned AS (
      SELECT c.zone_id, x.* FROM contributions x JOIN counters c ON c.id=x.counter_id
      WHERE c.zone_id IS NOT NULL AND x.source_at >= $1 AND x.source_at < $2
    ), zone_totals AS (
      SELECT zone_id,
        coalesce(sum(good) FILTER (WHERE mode <> 'set'),0) AS good,
        coalesce(sum(defects) FILTER (WHERE mode <> 'set'),0) AS defects,
        coalesce(sum(good) FILTER (WHERE mode = 'set'),0) AS "setsGood",
        coalesce(sum(defects) FILTER (WHERE mode = 'set'),0) AS "setsDefects",
        coalesce(sum(closed),0) AS closed, max(source_at) AS "lastAt"
      FROM zoned GROUP BY zone_id
    ), zone_hours AS (
      SELECT zone_id, array_agg(good ORDER BY hour) AS hourly FROM (
        SELECT z.id AS zone_id, h.hour, coalesce(sum(x.good),0) AS good
        FROM zones z CROSS JOIN generate_series(0,23) h(hour)
        LEFT JOIN zoned x ON x.zone_id=z.id AND extract(hour FROM x.source_at AT TIME ZONE 'Europe/Moscow')=h.hour
        GROUP BY z.id, h.hour) t GROUP BY zone_id
    ), zone_defects AS (
      SELECT e.defect_number, c.zone_id FROM events e JOIN batches b ON b.id=e.batch_id JOIN counters c ON c.id=b.counter_id
      WHERE e.defect_number IS NOT NULL AND c.zone_id IS NOT NULL
      UNION ALL
      SELECT k.defect_number, c.zone_id FROM count_corrections k JOIN batches b ON b.id=k.batch_id JOIN counters c ON c.id=b.counter_id
      WHERE k.defect_number IS NOT NULL AND c.zone_id IS NOT NULL
    ), fixes AS (
      SELECT d.zone_id, w.status FROM (
        SELECT DISTINCT ON (defect_number,unit) defect_number,status,at FROM defect_workflow ORDER BY defect_number,unit,version DESC
      ) w JOIN zone_defects d ON d.defect_number=w.defect_number
      WHERE w.at >= $1 AND w.at < $2 AND w.status IN ('good','scrapped')
    ), zone_stats AS (
      SELECT z.id, z.position, coalesce(t.good,0) AS good, coalesce(t.defects,0) AS defects,
        coalesce(t."setsGood",0) AS "setsGood", coalesce(t."setsDefects",0) AS "setsDefects", coalesce(t.closed,0) AS closed,
        t."lastAt", h.hourly,
        (SELECT count(*) FROM active a WHERE a."zoneId"=z.id) AS people,
        (SELECT count(*) FROM active a WHERE a."zoneId"=z.id AND a."onBreakSince" IS NOT NULL) AS resting,
        (SELECT count(*) FROM fixes f WHERE f.zone_id=z.id AND f.status='good') AS repaired,
        (SELECT count(*) FROM fixes f WHERE f.zone_id=z.id AND f.status='scrapped') AS scrapped
      FROM zones z LEFT JOIN zone_totals t ON t.zone_id=z.id LEFT JOIN zone_hours h ON h.zone_id=z.id
      WHERE NOT z.archived AND $3::uuid IS NULL
    )
    SELECT jsonb_build_object(
      'zones',coalesce((SELECT jsonb_agg(to_jsonb(z)-'position' ORDER BY z.position,z.id) FROM zone_stats z),'[]'::jsonb),
      'totals',(SELECT to_jsonb(r)-'counter_id'-'actor' FROM rolled r WHERE r.counter_id IS NULL AND r.actor IS NULL),
      'counters',coalesce((SELECT jsonb_agg(to_jsonb(r)-'counter_id'-'actor' ||
        jsonb_build_object('id',c.id,'name',c.name) ORDER BY c.name,c.id)
        FROM rolled r JOIN counters c ON c.id=r.counter_id),'[]'::jsonb),
      'people',coalesce((SELECT jsonb_agg(to_jsonb(r)-'counter_id'-'actor' ||
        jsonb_build_object('id',m.id,'name',m.name,'job',m.job) ORDER BY m.name,m.id)
        FROM rolled r JOIN members m ON m.id=r.actor),'[]'::jsonb),
      'active',coalesce((SELECT jsonb_agg(a ORDER BY a."startedAt",a.id) FROM active a),'[]'::jsonb)
    ) AS report
  `, [input.from, input.to, input.counter ?? null])
  return result.report
}
