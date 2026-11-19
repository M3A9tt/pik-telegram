import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { HttpError, member } from './db'
import type { CountValues } from './types'

export async function correctCount(db: PoolClient, actor: string, batchId: string, edit: {
  expected: CountValues & { closed: boolean }
  values: CountValues
  reason: string
}) {
  // Share the shift lock with start, break, and end so every edit belongs to an open shift.
  await db.query('SELECT pg_advisory_xact_lock(741060114, hashtext($1))', [actor])
  const shift = (await db.query<{ id: string; onBreak: boolean }>(`
    SELECT s.id, EXISTS (SELECT FROM shift_breaks b WHERE b.shift_id = s.id AND b.ended_at IS NULL) AS "onBreak"
    FROM shifts s WHERE s.actor = $1 AND s.ended_at IS NULL`, [actor])).rows[0]
  if (!shift) throw new HttpError(409, 'Начните смену перед исправлением подсчёта.')
  if (shift.onBreak) throw new HttpError(409, 'Продолжите смену перед исправлением подсчёта.')
  const locked = await db.query<{ name: string }>('SELECT c.name FROM counters c JOIN batches b ON b.counter_id = c.id WHERE b.id = $1 FOR UPDATE OF c', [batchId])
  if (!locked.rowCount) throw new HttpError(404, 'Запись подсчёта не найдена.')
  if (!(await member(db, actor))?.can_edit_counts) throw new HttpError(403, 'Право исправлять подсчёт истекло.')
  const current = (await db.query<CountValues & { closedAt: Date | null }>(
    'SELECT label, target, good, defects, closed_at AS "closedAt" FROM batches WHERE id = $1', [batchId],
  )).rows[0]
  const values = edit.values
  const expected = edit.expected
  if (Boolean(current.closedAt) !== expected.closed || current.good !== expected.good ||
      current.defects !== expected.defects || current.target !== expected.target || current.label !== expected.label) {
    throw new HttpError(409, 'Данные подсчёта изменились. Откройте редактирование снова.')
  }
  if ((current.target === null) !== (values.target === null)) {
    throw new HttpError(409, 'Режим счётчика можно выбрать при создании.')
  }
  if (!current.closedAt && values.target !== null && values.good > values.target) {
    throw new HttpError(409, 'Годных больше нормы. Увеличьте норму или укажите меньшее количество.')
  }
  const label = values.target === null ? '' : values.label
  const before = { label: current.label, target: current.target, good: current.good, defects: current.defects }
  const after = { ...values, label }
  const good = after.good - before.good
  const defects = after.defects - before.defects
  if (!good && !defects && before.label === after.label && before.target === after.target) return

  const id = randomUUID()
  await db.query(`INSERT INTO count_corrections (id,batch_id,editor,shift_id,counter_name,reason,before_values,after_values)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [id, batchId, actor, shift.id, locked.rows[0].name, edit.reason, before, after])
  if (good < 0 || defects < 0) {
    // Remove the most recent eligible pieces, retaining each piece's employee and reporting date.
    await db.query(`
      WITH contributions AS (
        SELECT u.id AS source_id, u.actor, u.recorded_at AS source_at,
          CASE WHEN d.id IS NULL THEN 1 ELSE 0 END AS good,
          CASE WHEN d.id IS NULL THEN 0 ELSE 1 END AS defects
        FROM events u LEFT JOIN events d ON d.item_id = u.id AND d.kind = 'defect'
        WHERE u.batch_id = $2 AND u.kind = 'unit'
        UNION ALL
        SELECT e.source_id, e.actor, e.source_at, e.good_delta, e.defects_delta
        FROM count_corrections c JOIN count_correction_entries e ON e.correction_id = c.id
        WHERE c.batch_id = $2
      ), remaining AS (
        SELECT source_id, actor, source_at, sum(good) AS good, sum(defects) AS defects
        FROM contributions GROUP BY source_id, actor, source_at
        HAVING sum(good) > 0 OR sum(defects) > 0
      ), allocations AS (
        SELECT source_id, actor, source_at,
          -LEAST(good, GREATEST(0, $3 - (sum(good) OVER newest - good)))::int AS good_delta,
          -LEAST(defects, GREATEST(0, $4 - (sum(defects) OVER newest - defects)))::int AS defects_delta
        FROM remaining WINDOW newest AS (ORDER BY source_at DESC, source_id ROWS UNBOUNDED PRECEDING)
      )
      INSERT INTO count_correction_entries (correction_id,source_id,actor,source_at,good_delta,defects_delta)
      SELECT $1, source_id, actor, source_at, good_delta, defects_delta FROM allocations
      WHERE good_delta <> 0 OR defects_delta <> 0
    `, [id, batchId, Math.max(0, -good), Math.max(0, -defects)])
  }
  if (good > 0 || defects > 0) {
    await db.query(`INSERT INTO count_correction_entries (correction_id,source_id,actor,source_at,good_delta,defects_delta)
      VALUES ($1,$1,$2,COALESCE($3::timestamptz,clock_timestamp()),$4,$5)`,
    [id, actor, current.closedAt, Math.max(0, good), Math.max(0, defects)])
  }
  await db.query('UPDATE batches SET label=$2, target=$3, good=$4, defects=$5 WHERE id=$1',
    [batchId, after.label, after.target, after.good, after.defects])
}
