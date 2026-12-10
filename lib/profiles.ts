import { database, HttpError, member } from './db'
import { shiftState } from './shifts'
import { summary } from './summary'
import { contributionsSql } from './count-contributions'
import { defectSummary } from './defects'
import { reportZone } from './workshop'
import type { Member, ProfileActivity, ProfileDay, ProfileView } from './types'
import { manager } from './types'
import { stationsEnabled } from './stations'

export async function profile(viewer: Member, id: string, offset: number, tz?: string): Promise<ProfileView> {
  const admin = manager(viewer.role)
  if (!admin && viewer.id !== id) throw new HttpError(404, 'Профиль не найден.')
  const db = database()
  const target = viewer.id === id ? viewer : await member(db, id)
  if (!target) throw new HttpError(404, 'Профиль не найден.')
  const zone = await reportZone(db, tz)
  const [totals, shift, activity, day, defects, stations] = await Promise.all([
    summary({ actor: id, offset: 0 }, viewer),
    shiftState(db, id),
    db.query<ProfileActivity>(`
      WITH entries AS (
        SELECT e.id,e.kind,e.recorded_at AS at,c.name AS "counterName",b.number,b.label,b.mode,
          b.deleted_at IS NOT NULL AS deleted,e.defect_subject AS subject,e.defect_detail AS detail,e.serial,
          NULL::text AS reason,NULL::jsonb AS before,NULL::jsonb AS after
        FROM events e JOIN batches b ON b.id=e.batch_id JOIN counters c ON c.id=b.counter_id
        WHERE e.actor=$1
        UNION ALL
        SELECT a.id,a.action,a.recorded_at,a.counter_name,b.number,b.label,b.mode,
          b.deleted_at IS NOT NULL,a.defect_subject,a.defect_detail,NULL,a.reason,COALESCE(a.operation_summary->'before',a.before_values),COALESCE(a.operation_summary->'after',a.after_values)
        FROM count_corrections a JOIN batches b ON b.id=a.batch_id
        WHERE a.editor=$1 AND a.operation_parent IS NULL
        UNION ALL
        SELECT s.id,s.kind,s.happened_at,NULL,NULL,NULL,NULL,false,NULL,NULL,NULL,NULL,NULL,NULL
        FROM shift_actions s WHERE s.actor=$1
      )
      SELECT * FROM entries ORDER BY at DESC,id DESC LIMIT 31 OFFSET $2
    `, [id, offset]),
    profileDay(id, zone),
    defectSummary(viewer, { actor: id, offset: 0 }),
    stationsEnabled(db),
  ])
  return {
    person: { id: target.id, name: target.name, job: target.job, role: target.role, active: target.active, stationNumber: stations ? target.station_number ?? null : null },
    totals: { good: totals.good, defects: totals.defects, closed: totals.closed, sets: totals.sets },
    shift: shift.last, activity: activity.rows.slice(0, 30), more: activity.rows.length > 30,
    day, defects: defects.defectReports.slice(0, 5), stations,
  }
}

/**
 * Итоги человека по дням в поясе устройства: сегодня целиком (по часам и счётчикам) и 14 прошлых дней —
 * для недели и «обычно к этому часу». Считается по тем же вкладам, что и сводка: правки и готовый подсчёт входят.
 */
async function profileDay(id: string, zone: string): Promise<ProfileDay> {
  const { rows: [row] } = await database().query<{ day: ProfileDay }>(`
    WITH bounds AS (
      SELECT (now() AT TIME ZONE $2)::date AS today, (now() AT TIME ZONE $2)::time AS clock,
        ((now() AT TIME ZONE $2)::date - 14)::timestamp AT TIME ZONE $2 AS since
    ), scoped_batches AS (
      SELECT b.*, c.name FROM batches b JOIN counters c ON c.id = b.counter_id WHERE b.deleted_at IS NULL
    ), contributions AS (
      ${contributionsSql('(SELECT since FROM bounds)')}
    ), mine AS (
      SELECT x.*, x.source_at AT TIME ZONE $2 AS local FROM contributions x, bounds
      WHERE x.actor = $1 AND x.source_at >= bounds.since
    ), today AS (
      SELECT m.* FROM mine m, bounds WHERE m.local::date = bounds.today
    ), days AS (
      SELECT m.local::date AS date, sum(m.good) AS good, sum(m.defects) AS defects,
        sum(m.good) FILTER (WHERE m.local::time <= bounds.clock) AS by_now
      FROM mine m, bounds GROUP BY m.local::date
    ), past AS (
      SELECT d.* FROM days d, bounds WHERE d.date < bounds.today AND d.good > 0
    )
    SELECT json_build_object(
      'date', to_char(bounds.today, 'YYYY-MM-DD'),
      'good', COALESCE((SELECT sum(good) FILTER (WHERE mode <> 'set') FROM today), 0),
      'defects', COALESCE((SELECT sum(defects) FILTER (WHERE mode <> 'set') FROM today), 0),
      'setsGood', COALESCE((SELECT sum(good) FILTER (WHERE mode = 'set') FROM today), 0),
      'setsDefects', COALESCE((SELECT sum(defects) FILTER (WHERE mode = 'set') FROM today), 0),
      'closed', COALESCE((SELECT sum(closed) FROM today), 0),
      'hourly', (SELECT json_agg(COALESCE(v.good, 0) ORDER BY h) FROM generate_series(0, 23) h
        LEFT JOIN (SELECT extract(hour FROM local)::int AS hour, sum(good) AS good FROM today GROUP BY 1) v ON v.hour = h),
      'counters', COALESCE((SELECT json_agg(t ORDER BY t.good DESC, t.name) FROM (
        SELECT c.id, c.name, c.mode, sum(x.good) AS good, sum(x.defects) AS defects, sum(x.closed) AS closed
        FROM today x JOIN counters c ON c.id = x.counter_id GROUP BY c.id, c.name, c.mode
        HAVING sum(x.good) <> 0 OR sum(x.defects) <> 0 OR sum(x.closed) <> 0) t), '[]'::json),
      'week', (SELECT json_agg(json_build_object('date', to_char(g.date, 'YYYY-MM-DD'), 'good', COALESCE(d.good, 0), 'defects', COALESCE(d.defects, 0)) ORDER BY g.date)
        FROM (SELECT (bounds.today - n)::date AS date FROM generate_series(0, 6) n) g LEFT JOIN days d ON d.date = g.date),
      'usual', CASE WHEN (SELECT count(*) FROM past) = 0 THEN NULL ELSE json_build_object(
        'days', (SELECT count(*) FROM past),
        'good', (SELECT round(avg(good)) FROM past),
        'byNow', (SELECT round(avg(COALESCE(by_now, 0))) FROM past)) END
    ) AS day FROM bounds
  `, [id, zone])
  return row.day
}
