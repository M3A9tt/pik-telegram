import { removeDefectOrdinals } from './defect-accounting'
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { HttpError } from './db'
import { correctionRows, insertCorrectionRows, resolveDefectGroups } from './correction-rows'
import type { CorrectionReport, CounterMode, CountValues, DefectDetails, DefectGroup, Member, SharedCorrection } from './types'

export async function correctCount(db: PoolClient, editor: Member, batchId: string, edit: {
  expected: CountValues & { closed: boolean; mode?: CounterMode; modeVersion?: number }
  values?: CountValues
  mode?: CounterMode
  action: 'edit' | 'mode' | 'delete' | 'add'
  requestId?: string
  amounts?: Pick<CountValues, 'good' | 'defects'>
  reset?: boolean
  confirmed?: boolean
  reason?: string
  report?: DefectDetails
  defectGroups?: DefectGroup[]
  scanReminder?: boolean
  expectedScanReminder?: boolean
}) {
  const actor = editor.id
  // Serialize with shift start and end so every edit belongs to an open shift, including breaks.
  await db.query('SELECT pg_advisory_xact_lock(741060114, hashtext($1))', [actor])
  const shift = (await db.query<{ id: string }>('SELECT id FROM shifts WHERE actor=$1 AND ended_at IS NULL', [actor])).rows[0]
  if (!shift) throw new HttpError(409, 'Начните смену перед исправлением подсчёта.')
  const counter = (await db.query<{ id: string; name: string; target: number | null; mode: CounterMode; owner_id: string | null; scan_reminder: boolean }>(
    `SELECT c.id,c.name,c.target,c.mode,c.owner_id,c.scan_reminder FROM counters c JOIN batches b ON b.counter_id=c.id
      WHERE b.id=$1 FOR UPDATE OF c`,
    [batchId],
  )).rows[0]
  if (!counter) throw new HttpError(404, 'Запись подсчёта не найдена.')
  const advanced = editor.can_edit_counts
  if (!advanced && (edit.action === 'mode' || edit.action === 'delete')) {
    throw new HttpError(403, 'Для этой правки нужно разрешение администратора.')
  }
  if (edit.action === 'add') {
    if (!edit.requestId || !edit.amounts || (!edit.amounts.good && !edit.amounts.defects)) {
      throw new HttpError(400, 'Укажите, сколько годных или брака нужно добавить.')
    }
    const saved = (await db.query<{ batchId: string; editor: string; action: string; reason: string; before: CountValues; after: CountValues; subject: string | null; detail: string | null }>(
      'SELECT batch_id AS "batchId",editor,action,reason,before_values AS before,after_values AS after,defect_subject AS subject,defect_detail AS detail FROM count_corrections WHERE id=$1',
      [edit.requestId],
    )).rows[0]
    if (saved) {
      if (saved.editor === actor && saved.batchId === batchId && saved.action === 'add' && saved.reason === (edit.reason ?? 'Внесён готовый подсчёт') &&
          saved.subject === (edit.amounts.defects > 0 ? edit.report?.subject ?? null : null) &&
          saved.detail === (edit.amounts.defects > 0 ? edit.report?.detail ?? null : null) &&
          saved.after.good - saved.before.good === edit.amounts.good && saved.after.defects - saved.before.defects === edit.amounts.defects) return
      throw new HttpError(409, 'Идентификатор записи уже использован.')
    }
  }
  const current = (await db.query<CountValues & { number: number; mode: CounterMode; modeVersion: number; closedAt: Date | null; deletedAt: Date | null }>(
    `SELECT label,target,good,defects,number,mode,mode_version AS "modeVersion",
       closed_at AS "closedAt",deleted_at AS "deletedAt" FROM batches WHERE id=$1`, [batchId],
  )).rows[0]
  if (current.deletedAt) throw new HttpError(409, 'Эту партию уже удалили.')
  const expected = edit.expected
  const changedValues = current.good !== expected.good || current.defects !== expected.defects ||
    current.target !== expected.target || current.label !== expected.label
  if (Boolean(current.closedAt) !== expected.closed || (edit.action !== 'add' && changedValues) ||
      current.modeVersion !== (expected.modeVersion ?? 0) || (expected.mode && current.mode !== expected.mode)) {
    throw new HttpError(409, 'Данные подсчёта изменились. Откройте редактирование снова.')
  }

  const scanChanged = edit.scanReminder !== undefined && edit.scanReminder !== counter.scan_reminder
  if (edit.scanReminder !== undefined) {
    if (current.closedAt || (edit.action !== 'edit' && edit.action !== 'mode') ||
        (editor.role !== 'admin' && counter.owner_id !== actor)) {
      throw new HttpError(403, 'Требование ввода номера может менять владелец счётчика или администратор.')
    }
    if (counter.scan_reminder !== edit.expectedScanReminder) {
      throw new HttpError(409, 'Требование ввода номера изменилось. Откройте редактирование снова.')
    }
  }

  const before = { label: current.label, target: current.target, good: current.good, defects: current.defects, mode: current.mode }
  const after = { ...before }
  if (edit.action === 'delete') {
    if (current.mode !== 'batch') throw new HttpError(409, 'Удалить можно только партию.')
    if (!edit.confirmed) throw new HttpError(400, 'Подтвердите удаление партии.')
    after.good = 0
    after.defects = 0
  } else if (edit.action === 'add' && edit.amounts) {
    after.good += edit.amounts.good
    after.defects += edit.amounts.defects
    if (after.good > 2_147_483_647 || after.defects > 2_147_483_647) {
      throw new HttpError(400, 'Количество слишком большое.')
    }
    if (!current.closedAt && after.target !== null && after.good + after.defects > after.target) {
      const remaining = Math.max(0, after.target - before.good - before.defects)
      throw new HttpError(409, `В этой партии осталось ${remaining} шт. до нормы. Остаток внесите в следующую партию.`)
    }
  } else {
    if (!edit.values) throw new HttpError(400, 'Укажите значения подсчёта.')
    if (edit.action === 'mode') {
      if (current.closedAt) throw new HttpError(409, 'Тип подсчёта меняется у текущего счётчика.')
      if (!edit.mode || edit.mode === current.mode || edit.reset === undefined) {
        throw new HttpError(400, 'Выберите новый тип и укажите, нужно ли обнулить подсчёт.')
      }
      after.mode = edit.mode
      after.target = edit.values.target
      after.label = edit.values.label
      if (edit.reset) { after.good = 0; after.defects = 0 }
    } else {
      if (!advanced && (edit.values.target !== before.target || edit.values.label !== before.label)) {
        throw new HttpError(403, 'Оператор может исправлять количество. Название и норму партии меняют сотрудники с разрешением.')
      }
      Object.assign(after, edit.values)
      if ((before.good > 0 || before.defects > 0) && after.good === 0 && after.defects === 0 && !edit.reset) {
        throw new HttpError(400, 'Подтвердите обнуление подсчёта.')
      }
    }
    if ((after.mode === 'batch') !== (after.target !== null)) throw new HttpError(400, 'Проверьте тип и норму подсчёта.')
    if (after.mode !== 'batch') after.label = ''
    const total = after.good + after.defects
    const withinRecordedTotal = after.target === before.target && total <= before.good + before.defects
    if (!current.closedAt && after.target !== null &&
        (after.good > after.target || (total > after.target && !withinRecordedTotal))) {
      throw new HttpError(409, 'Сумма годных и брака больше нормы. Увеличьте норму или укажите меньшее количество.')
    }
  }

  const good = after.good - before.good
  const defects = after.defects - before.defects
  if ((counter.scan_reminder || edit.scanReminder) && good + defects > 0) {
    throw new HttpError(409, 'Новые изделия добавляйте через «+1» с номером.')
  }
  if (edit.action === 'edit' && !scanChanged && !good && !defects && before.label === after.label && before.target === after.target) return
  const groups = resolveDefectGroups(Math.max(0, defects), edit.defectGroups, edit.report)
  if (!edit.reason && (edit.action === 'delete' || good + defects < 0 || (edit.action === 'mode' && edit.reset))) {
    throw new HttpError(400, 'Укажите причину уменьшения, обнуления или удаления.')
  }
  const reason = edit.reason ?? (edit.action === 'add' ? 'Внесён готовый подсчёт' :
    edit.action === 'mode' ? 'Изменён тип подсчёта' : scanChanged && !good && !defects ?
      'Изменено требование к серийному номеру' : 'Исправлен подсчёт')
  const id = edit.requestId ?? randomUUID()
  await insertCorrectionRows(db, correctionRows(id, batchId,
    scanChanged ? { ...before, scanReminder: counter.scan_reminder } : before,
    scanChanged ? { ...after, scanReminder: edit.scanReminder } : after, groups), {
    actor, shift: shift.id, counterName: counter.name, reason, action: edit.action, sourceAt: current.closedAt,
  })
  if (edit.action === 'delete') {
    await db.query('UPDATE batches SET deleted_at=clock_timestamp() WHERE id=$1', [batchId])
    if (!current.closedAt) {
      await db.query('INSERT INTO batches (id,counter_id,number,target,mode) VALUES (gen_random_uuid(),$1,$2,$3,$4)',
        [counter.id, current.number + 1, counter.target, counter.mode])
    }
    return
  }
  if (good < 0 || defects < 0) {
    // Remove the most recent eligible pieces, retaining each piece's employee and reporting date.
    const removed = (await db.query<{ good: number; defects: number }>(`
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
        FROM contributions
        GROUP BY source_id, actor, source_at
        HAVING sum(good) > 0 OR sum(defects) > 0
      ), allocations AS (
        SELECT source_id, actor, source_at,
          -LEAST(good, GREATEST(0, $3 - (sum(good) OVER newest - good)))::int AS good_delta,
          -LEAST(defects, GREATEST(0, $4 - (sum(defects) OVER newest - defects)))::int AS defects_delta
        FROM remaining WINDOW newest AS (ORDER BY source_at DESC, source_id ROWS UNBOUNDED PRECEDING)
      ), inserted AS (
        INSERT INTO count_correction_entries (correction_id,source_id,actor,source_at,good_delta,defects_delta)
        SELECT $1, source_id, actor, source_at, good_delta, defects_delta FROM allocations
        WHERE good_delta <> 0 OR defects_delta <> 0 RETURNING good_delta, defects_delta
      )
      SELECT COALESCE(sum(good_delta), 0)::int AS good, COALESCE(sum(defects_delta), 0)::int AS defects FROM inserted
    `, [id, batchId, Math.max(0, -good), Math.max(0, -defects)])).rows[0]
    if (removed.good !== Math.min(good, 0) || removed.defects !== Math.min(defects, 0)) {
      throw new HttpError(409, 'Итог изменился. Откройте редактирование снова.')
    }
  }
  if (defects < 0) await removeDefectOrdinals(db, id)
  const reset = (before.good > 0 || before.defects > 0) && after.good === 0 && after.defects === 0
  await db.query(`UPDATE batches SET label=$2,target=$3,good=$4,defects=$5,mode=$6,
    mode_version=mode_version + $7 WHERE id=$1`,
    [batchId, after.label, after.target, after.good, after.defects, after.mode, edit.action === 'mode' || reset ? 1 : 0])
  if (edit.action === 'mode') {
    await db.query('UPDATE counters SET target=$2,mode=$3 WHERE id=$1', [counter.id, after.target, after.mode])
  }
  if (scanChanged) {
    await db.query('UPDATE counters SET scan_reminder=$2 WHERE id=$1', [counter.id, edit.scanReminder])
  }
}


export async function countHistory(db: Pool, filters: {
  counter?: string; correctionBatch?: string; actor?: string; from?: string; to?: string; offset: number
}): Promise<CorrectionReport> {
  const result = await db.query<SharedCorrection>(`
    WITH recent AS (
      SELECT c.*,b.number FROM count_corrections c JOIN batches b ON b.id=c.batch_id
      WHERE c.operation_parent IS NULL AND ($1::uuid IS NULL OR b.counter_id=$1)
        AND ($2::text IS NULL OR c.editor=$2)
        AND ($6::uuid IS NULL OR c.batch_id=$6)
        AND ($3::timestamptz IS NULL OR c.recorded_at >= $3)
        AND ($4::timestamptz IS NULL OR c.recorded_at < $4)
      ORDER BY c.recorded_at DESC,c.id DESC LIMIT 31 OFFSET $5
    )
    SELECT c.id,c.number,c.counter_name AS "counterName",c.recorded_at AS at,c.reason,c.action,
      EXISTS (SELECT FROM defect_workflow w WHERE w.id=c.id AND w.status='good') AS repaired,
      COALESCE(c.operation_summary->'before',c.before_values) AS before,
      COALESCE(c.operation_summary->'after',c.after_values) AS after,
      c.operation_summary->'defectGroups' AS "defectGroups",m.name AS "editorName",ARRAY(
        SELECT collaborator.name FROM members collaborator
        JOIN (
          SELECT e.actor AS id FROM events e WHERE e.batch_id=c.batch_id AND e.recorded_at <= c.recorded_at
          UNION
          SELECT earlier.editor FROM count_corrections earlier WHERE earlier.batch_id=c.batch_id
            AND (earlier.recorded_at,earlier.id) < (c.recorded_at,c.id)
        ) people ON people.id=collaborator.id
        WHERE collaborator.id<>c.editor ORDER BY collaborator.name,collaborator.id
      ) AS "otherParticipants"
    FROM recent c JOIN members m ON m.id=c.editor ORDER BY c.recorded_at DESC,c.id DESC
  `, [filters.counter ?? null, filters.actor ?? null, filters.from ?? null, filters.to ?? null, filters.offset, filters.correctionBatch ?? null])
  return { history: result.rows.slice(0, 30), more: result.rows.length > 30 }
}
