import type { Pool, PoolClient } from 'pg'
import { HttpError, transaction } from './db'
import { placeShift } from './zones'
import type { Member, ShiftAction, ShiftReport, ShiftState } from './types'

const details = `SELECT s.id, s.name, s.job, s.started_at AS "startedAt", s.ended_at AS "endedAt",
  s.planned_end AS "plannedEnd", s.closed_by_schedule AS "autoClosed", s.zone_id AS "zoneId", s.lunch_confirmed AS "lunchConfirmed",
  COALESCE((SELECT json_agg(json_build_object('id', b.id, 'startedAt', b.started_at, 'endedAt', b.ended_at)
    ORDER BY b.started_at, b.id) FROM shift_breaks b WHERE b.shift_id = s.id), '[]'::json) AS breaks
  FROM shifts s`

export async function shiftState(db: Pool | PoolClient, actor: string): Promise<ShiftState> {
  const result = await db.query<ShiftState>(`
    SELECT (SELECT id FROM shift_actions WHERE actor = $1 ORDER BY seq DESC LIMIT 1) AS version,
      (SELECT row_to_json(last) FROM (${details}
        WHERE s.actor = $1 ORDER BY (SELECT seq FROM shift_actions WHERE id = s.id) DESC LIMIT 1) last) AS last,
      (SELECT json_build_object('starts', to_char(starts, 'HH24:MI'), 'ends', to_char(ends, 'HH24:MI'),
        'lunchStarts', to_char(lunch_starts, 'HH24:MI'), 'lunchEnds', to_char(lunch_ends, 'HH24:MI'))
        FROM shift_schedule) AS schedule
  `, [actor])
  return result.rows[0]
}

export async function recordShift(db: PoolClient, actor: Member, action: ShiftAction) {
  // Serialize shift transitions for this operator, including when no shift exists yet.
  await db.query('SELECT pg_advisory_xact_lock(741060114, hashtext($1))', [actor.id])
  await closeIfOverdue(db, actor.id)
  const previous = (await db.query('SELECT actor, kind FROM shift_actions WHERE id = $1', [action.id])).rows[0]
  const state = await shiftState(db, actor.id)
  if (previous) {
    if (previous.actor === actor.id && previous.kind === action.kind) return state
    throw new HttpError(409, 'Идентификатор действия уже использован.')
  }
  if (state.version !== action.expected) throw new HttpError(409, 'Состояние смены изменилось. Повторите действие.')
  const lastEvent = (await db.query('SELECT happened_at FROM shift_actions WHERE id = $1', [state.version])).rows[0]
  const at = new Date(Math.max(lastEvent?.happened_at.getTime() ?? 0, Math.min(action.tappedAt, Date.now())))
  const open = state.last?.endedAt === null ? state.last : null
  const resting = open?.breaks.find(interval => interval.endedAt === null)
  if (action.kind === 'start') {
    if (open) throw new HttpError(409, 'Смена уже открыта.')
    await db.query('INSERT INTO shifts (id, actor, name, job, started_at, planned_end) VALUES ($1,$2,$3,$4,$5,pik_planned_end($5))',
      [action.id, actor.id, actor.name, actor.job, at])
    if (action.zoneId) await placeShift(db, action.id, action.zoneId, at)
  } else {
    if (!open) throw new HttpError(409, 'Сначала начните смену.')
    if (action.kind === 'pause') {
      if (resting) throw new HttpError(409, 'Обед уже начался.')
      if (open.breaks.length) throw new HttpError(409, 'Обед уже был. Время обеда можно поправить при завершении смены.')
      await db.query('INSERT INTO shift_breaks (id, shift_id, started_at) VALUES ($1,$2,$3)', [action.id, open.id, at])
    }
    if (action.kind === 'resume' && !resting) throw new HttpError(409, 'Сейчас не обед.')
    if (action.kind === 'end' && action.lunch !== undefined) {
      // Перед закрытием человек сам указывает обед: он заменяет отмеченный кнопкой или начатый автоматически.
      const lunch = action.lunch
      if (lunch) {
        const started = Date.parse(open.startedAt)
        if (!(lunch.from < lunch.to) || lunch.from < started || lunch.to > at.getTime() || lunch.to - lunch.from > 3 * 3_600_000) {
          throw new HttpError(400, 'Обед должен быть внутри смены и не длиннее 3 часов.')
        }
      }
      await db.query('DELETE FROM shift_breaks WHERE shift_id = $1', [open.id])
      if (lunch) await db.query('INSERT INTO shift_breaks (id, shift_id, started_at, ended_at) VALUES (gen_random_uuid(), $1, $2, $3)',
        [open.id, new Date(lunch.from), new Date(lunch.to)])
      await db.query('UPDATE shifts SET lunch_confirmed = true WHERE id = $1', [open.id])
    }
    if ((action.kind === 'resume' || (action.kind === 'end' && action.lunch === undefined)) && resting) {
      await db.query('UPDATE shift_breaks SET ended_at = $2 WHERE id = $1', [resting.id, at])
    }
    if (action.kind === 'end') await db.query('UPDATE shifts SET ended_at = $2 WHERE id = $1', [open.id, at])
  }
  await db.query('INSERT INTO shift_actions (id, actor, kind, happened_at) VALUES ($1,$2,$3,$4)',
    [action.id, actor.id, action.kind, at])
  return shiftState(db, actor.id)
}

// Отклик — подсчёт за 10 минут до конца смены или позже: смена продлевается до часа после последнего подсчёта.
const responseWindow = "interval '10 minutes'"
const quietLimit = 3_600_000

async function closeIfOverdue(db: PoolClient, actor: string) {
  const open = (await db.query<{ id: string; planned_end: Date; last_action: Date; last_count: Date | null }>(`
    SELECT s.id, s.planned_end,
      (SELECT max(happened_at) FROM shift_actions WHERE actor = s.actor) AS last_action,
      (SELECT max(recorded_at) FROM events WHERE actor = s.actor AND recorded_at >= s.planned_end - ${responseWindow}) AS last_count
    FROM shifts s WHERE s.actor = $1 AND s.ended_at IS NULL AND s.planned_end <= now()
  `, [actor])).rows[0]
  if (!open) return false
  if (open.last_count && open.last_count.getTime() + quietLimit > Date.now()) return false
  const at = new Date(Math.max(open.planned_end.getTime(), open.last_count?.getTime() ?? 0, open.last_action.getTime()))
  await db.query('UPDATE shift_breaks SET ended_at = $2 WHERE shift_id = $1 AND ended_at IS NULL', [open.id, at])
  await db.query('UPDATE shifts SET ended_at = $2, closed_by_schedule = true WHERE id = $1', [open.id, at])
  await db.query("INSERT INTO shift_actions (id, actor, kind, happened_at) VALUES (gen_random_uuid(), $1, 'end', $2)", [actor, at])
  return true
}

/** Закрывает смены, у которых закончилось время по расписанию и никто не откликнулся. Дёшево, если таких нет. */
async function startLunchIfLate(db: PoolClient, actor: string) {
  const open = (await db.query<{ id: string; lunch: Date; last_action: Date; last_count: Date | null }>(`
    SELECT s.id, d.lunch,
      (SELECT max(happened_at) FROM shift_actions WHERE actor = s.actor) AS last_action,
      (SELECT max(recorded_at) FROM events WHERE actor = s.actor AND recorded_at >= d.lunch) AS last_count
    FROM shifts s CROSS JOIN shift_schedule c,
      LATERAL (SELECT ((now() AT TIME ZONE 'Europe/Moscow')::date + c.lunch_starts) AT TIME ZONE 'Europe/Moscow' AS lunch) d
    WHERE s.actor = $1 AND s.ended_at IS NULL AND s.started_at < d.lunch AND now() >= d.lunch + interval '5 minutes'
      AND NOT EXISTS (SELECT FROM shift_breaks b WHERE b.shift_id = s.id)
  `, [actor])).rows[0]
  if (!open) return false
  const at = new Date(Math.max(open.lunch.getTime(), open.last_action.getTime(), open.last_count?.getTime() ?? 0))
  await db.query('INSERT INTO shift_breaks (id, shift_id, started_at, auto) VALUES (gen_random_uuid(), $1, $2, true)', [open.id, at])
  await db.query("INSERT INTO shift_actions (id, actor, kind, happened_at) VALUES (gen_random_uuid(), $1, 'pause', $2)", [actor, at])
  return true
}

/** Обед, начатый сам, сам и заканчивается: в конце обеда по расписанию (но не раньше чем через час после начала). */
async function endAutoLunch(db: PoolClient, actor: string) {
  const open = (await db.query<{ id: string; at: Date }>(`
    SELECT b.id, GREATEST(d.lunch_end, b.started_at + (c.lunch_ends - c.lunch_starts)) AS at
    FROM shift_breaks b JOIN shifts s ON s.id = b.shift_id CROSS JOIN shift_schedule c,
      LATERAL (SELECT ((b.started_at AT TIME ZONE 'Europe/Moscow')::date + c.lunch_ends) AT TIME ZONE 'Europe/Moscow' AS lunch_end) d
    WHERE s.actor = $1 AND s.ended_at IS NULL AND b.ended_at IS NULL AND b.auto
      AND now() >= GREATEST(d.lunch_end, b.started_at + (c.lunch_ends - c.lunch_starts))
  `, [actor])).rows[0]
  if (!open) return false
  await db.query('UPDATE shift_breaks SET ended_at = $2 WHERE id = $1', [open.id, open.at])
  await db.query("INSERT INTO shift_actions (id, actor, kind, happened_at) VALUES (gen_random_uuid(), $1, 'resume', $2)", [actor, open.at])
  return true
}

export async function settleShifts(db: Pool) {
  const { rows } = await db.query<{ actor: string }>(`
    SELECT s.actor FROM shifts s CROSS JOIN shift_schedule c WHERE s.ended_at IS NULL AND (s.planned_end <= now() OR (
      now() >= ((now() AT TIME ZONE 'Europe/Moscow')::date + c.lunch_starts) AT TIME ZONE 'Europe/Moscow' + interval '5 minutes'
      AND s.started_at < ((now() AT TIME ZONE 'Europe/Moscow')::date + c.lunch_starts) AT TIME ZONE 'Europe/Moscow'
      AND NOT EXISTS (SELECT FROM shift_breaks b WHERE b.shift_id = s.id))
      OR EXISTS (SELECT FROM shift_breaks b WHERE b.shift_id = s.id AND b.auto AND b.ended_at IS NULL
        AND now() >= ((b.started_at AT TIME ZONE 'Europe/Moscow')::date + c.lunch_ends) AT TIME ZONE 'Europe/Moscow'))`)
  let closed = 0
  for (const { actor } of rows) {
    // Каждый сотрудник — своя транзакция: сбой на одном не мешает закрыть смены остальным.
    try {
      await transaction(async client => {
        await client.query('SELECT pg_advisory_xact_lock(741060114, hashtext($1))', [actor])
        await endAutoLunch(client, actor)
        if (await closeIfOverdue(client, actor)) closed++
        else await startLunchIfLate(client, actor)
      })
    } catch (error) { console.error('Pik settle shift', actor, error) }
  }
  return closed
}

export async function extendShift(db: PoolClient, actor: string, minutes: number) {
  await db.query('SELECT pg_advisory_xact_lock(741060114, hashtext($1))', [actor])
  const result = await db.query(`UPDATE shifts SET planned_end = GREATEST(planned_end, now()) + make_interval(mins => $2)
    WHERE actor = $1 AND ended_at IS NULL`, [actor, minutes])
  if (!result.rowCount) throw new HttpError(409, 'Смена уже закрыта.')
  return shiftState(db, actor)
}

export async function setSchedule(db: Pool, starts: string, ends: string, lunchStarts?: string, lunchEnds?: string) {
  if (starts >= ends) throw new HttpError(400, 'Начало рабочего дня должно быть раньше конца.')
  if (lunchStarts && lunchEnds && !(starts < lunchStarts && lunchStarts < lunchEnds && lunchEnds < ends)) {
    throw new HttpError(400, 'Обед должен быть внутри рабочего дня.')
  }
  await db.query('UPDATE shift_schedule SET starts = $1, ends = $2, lunch_starts = COALESCE($3::time, lunch_starts), lunch_ends = COALESCE($4::time, lunch_ends)',
    [starts, ends, lunchStarts ?? null, lunchEnds ?? null])
}

export async function shiftReport(db: Pool, filters: { actor?: string; from?: string; to?: string; shiftOffset: number }, auditScope: string | null) {
  const result = await db.query<{ report: ShiftReport }>(`
    WITH bounds AS (
      SELECT COALESCE($2::timestamptz, '-infinity') AS lo,
        LEAST(COALESCE($3::timestamptz, now()), now()) AS hi
    ), scoped AS (
      SELECT s.id, GREATEST(s.started_at, w.lo) AS lo, LEAST(COALESCE(s.ended_at, w.hi), w.hi) AS hi
      FROM shifts s CROSS JOIN bounds w
      WHERE ($1::text IS NULL OR s.actor = $1) AND w.lo < w.hi
        AND s.started_at < w.hi AND COALESCE(s.ended_at, w.hi) > w.lo
    ), totals AS (
      SELECT COALESCE(sum(extract(epoch FROM hi - lo) * 1000), 0)::bigint AS elapsed,
        COALESCE(sum((SELECT sum(GREATEST(0, extract(epoch FROM
          LEAST(COALESCE(b.ended_at, s.hi), s.hi) - GREATEST(b.started_at, s.lo))) * 1000)
          FROM shift_breaks b WHERE b.shift_id = s.id)), 0)::bigint AS break
      FROM scoped s
    ), history AS (
      ${details} JOIN scoped ON scoped.id = s.id ORDER BY s.started_at DESC, s.id DESC LIMIT 21 OFFSET $4
    )
    SELECT json_build_object('workMs', elapsed - break, 'breakMs', break,
      'history', COALESCE((SELECT json_agg(to_jsonb(h) || jsonb_build_object('corrections', COALESCE((
        SELECT jsonb_agg(jsonb_build_object('id', c.id, 'number', b.number, 'counterName', c.counter_name,
          'at', c.recorded_at, 'reason', c.reason, 'action', c.action,
          'before', COALESCE(c.operation_summary->'before',c.before_values),
          'after', COALESCE(c.operation_summary->'after',c.after_values),
          'defectGroups',c.operation_summary->'defectGroups')
          ORDER BY c.recorded_at DESC, c.id) FROM count_corrections c JOIN batches b ON b.id = c.batch_id
        WHERE c.shift_id = h.id AND c.operation_parent IS NULL AND ($5::text = '*' OR c.editor = $5)
      ), '[]'::jsonb)) ORDER BY h."startedAt" DESC, h.id DESC)
        FROM (SELECT * FROM history LIMIT 20) h), '[]'::json),
      'more', (SELECT count(*) > 20 FROM history)) AS report FROM totals
  `, [filters.actor ?? null, filters.from ?? null, filters.to ?? null, filters.shiftOffset, auditScope])
  return result.rows[0].report
}
