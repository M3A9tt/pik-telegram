import type { Pool, PoolClient } from 'pg'
import { HttpError } from './db'
import type { Member, ShiftAction, ShiftReport, ShiftState } from './types'

const details = `SELECT s.id, s.name, s.job, s.started_at AS "startedAt", s.ended_at AS "endedAt",
  COALESCE((SELECT json_agg(json_build_object('id', b.id, 'startedAt', b.started_at, 'endedAt', b.ended_at)
    ORDER BY b.started_at, b.id) FROM shift_breaks b WHERE b.shift_id = s.id), '[]'::json) AS breaks
  FROM shifts s`

export async function shiftState(db: Pool | PoolClient, actor: string): Promise<ShiftState> {
  const result = await db.query<ShiftState>(`
    SELECT (SELECT id FROM shift_actions WHERE actor = $1 ORDER BY seq DESC LIMIT 1) AS version,
      (SELECT row_to_json(last) FROM (${details}
        WHERE s.actor = $1 ORDER BY (SELECT seq FROM shift_actions WHERE id = s.id) DESC LIMIT 1) last) AS last
  `, [actor])
  return result.rows[0]
}

export async function recordShift(db: PoolClient, actor: Member, action: ShiftAction) {
  // Serialize shift transitions for this operator, including when no shift exists yet.
  await db.query('SELECT pg_advisory_xact_lock(741060114, hashtext($1))', [actor.id])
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
    await db.query('INSERT INTO shifts (id, actor, name, job, started_at) VALUES ($1,$2,$3,$4,$5)',
      [action.id, actor.id, actor.name, actor.job, at])
  } else {
    if (!open) throw new HttpError(409, 'Сначала начните смену.')
    if (action.kind === 'pause') {
      if (resting) throw new HttpError(409, 'Перерыв уже начался.')
      await db.query('INSERT INTO shift_breaks (id, shift_id, started_at) VALUES ($1,$2,$3)', [action.id, open.id, at])
    }
    if (action.kind === 'resume' && !resting) throw new HttpError(409, 'Сейчас перерыва нет.')
    if ((action.kind === 'resume' || action.kind === 'end') && resting) {
      await db.query('UPDATE shift_breaks SET ended_at = $2 WHERE id = $1', [resting.id, at])
    }
    if (action.kind === 'end') await db.query('UPDATE shifts SET ended_at = $2 WHERE id = $1', [open.id, at])
  }
  await db.query('INSERT INTO shift_actions (id, actor, kind, happened_at) VALUES ($1,$2,$3,$4)',
    [action.id, actor.id, action.kind, at])
  return shiftState(db, actor.id)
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
          'repaired', EXISTS (SELECT FROM defect_workflow w WHERE w.id=c.id AND w.status='good'),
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
