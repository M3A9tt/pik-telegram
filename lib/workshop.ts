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
      SELECT s.actor AS id,s.name,s.job,s.started_at AS "startedAt",rest.started_at AS "onBreakSince"
      FROM shifts s JOIN members m ON m.id=s.actor AND m.active
      LEFT JOIN shift_breaks rest ON rest.shift_id=s.id AND rest.ended_at IS NULL
      WHERE s.ended_at IS NULL
    )
    SELECT jsonb_build_object(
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
