import { database, HttpError, member } from './db'
import { shiftState } from './shifts'
import { summary } from './summary'
import type { Member, ProfileActivity, ProfileView } from './types'

export async function profile(viewer: Member, id: string, offset: number): Promise<ProfileView> {
  const admin = viewer.role === 'admin'
  if (!admin && viewer.id !== id) throw new HttpError(404, 'Профиль не найден.')
  const db = database()
  const target = viewer.id === id ? viewer : await member(db, id)
  if (!target) throw new HttpError(404, 'Профиль не найден.')
  const [totals, shift, activity] = await Promise.all([
    summary({ actor: id, offset: 0 }, viewer),
    shiftState(db, id),
    db.query<ProfileActivity>(`
      WITH entries AS (
        SELECT e.id,e.kind,e.recorded_at AS at,c.name AS "counterName",b.number,b.label,b.mode,
          b.deleted_at IS NOT NULL AS deleted,e.defect_subject AS subject,e.defect_detail AS detail,
          NULL::text AS reason,NULL::jsonb AS before,NULL::jsonb AS after
        FROM events e JOIN batches b ON b.id=e.batch_id JOIN counters c ON c.id=b.counter_id
        WHERE e.actor=$1 AND ($2::boolean OR c.owner_id IS NULL OR c.owner_id=$3)
        UNION ALL
        SELECT a.id,a.action,a.recorded_at,a.counter_name,b.number,b.label,b.mode,
          b.deleted_at IS NOT NULL,a.defect_subject,a.defect_detail,a.reason,a.before_values,a.after_values
        FROM count_corrections a JOIN batches b ON b.id=a.batch_id JOIN counters c ON c.id=b.counter_id
        WHERE a.editor=$1 AND ($2::boolean OR c.owner_id IS NULL OR c.owner_id=$3)
        UNION ALL
        SELECT s.id,s.kind,s.happened_at,NULL,NULL,NULL,NULL,false,NULL,NULL,NULL,NULL,NULL
        FROM shift_actions s WHERE s.actor=$1
      )
      SELECT * FROM entries ORDER BY at DESC,id DESC LIMIT 31 OFFSET $4
    `, [id, admin, viewer.role === 'operator' ? viewer.id : null, offset]),
  ])
  return {
    person: { id: target.id, name: target.name, job: target.job, role: target.role, active: target.active },
    totals: { good: totals.good, defects: totals.defects, closed: totals.closed, sets: totals.sets },
    shift: shift.last, activity: activity.rows.slice(0, 30), more: activity.rows.length > 30,
  }
}
