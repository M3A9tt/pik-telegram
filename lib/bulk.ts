import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { currentBatch, HttpError } from './db'
import { correctionRows, insertCorrectionRows, resolveDefectGroups } from './correction-rows'
import type { Counter, CounterMode, DefectDetails, DefectGroup, Member } from './types'

export async function once<T>(db: PoolClient, actor: string, id: string, kind: 'counters' | 'batches' | 'corrections' | 'pallets', input: object, run: () => Promise<T>) {
  await db.query('SELECT pg_advisory_xact_lock(741060116, hashtext($1))', [id])
  const saved = (await db.query<{ actor: string; kind: string; matches: boolean; result: T }>(
    'SELECT actor,kind,input=$2::jsonb AS matches,result FROM bulk_requests WHERE id=$1', [id, input],
  )).rows[0]
  if (saved) {
    if (saved.actor === actor && saved.kind === kind && saved.matches) return saved.result
    throw new HttpError(409, 'Идентификатор записи уже использован.')
  }
  const result = await run()
  await db.query('INSERT INTO bulk_requests (id,actor,kind,input,result) VALUES ($1,$2,$3,$4,$5)',
    [id, actor, kind, input, JSON.stringify(result)])
  return result
}

/** Одно название — один счётчик на позиции: регистр, «ё» и лишние пробелы не различаем. */
export const counterKeySql = (column: string) =>
  `btrim(regexp_replace(replace(lower(translate(${column},
    'АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ','абвгдеёжзийклмнопрстуфхцчшщъыьэюя')),'ё','е'),'\\s+',' ','g'))`

export async function lockCounterNames(db: PoolClient) {
  await db.query('SELECT pg_advisory_xact_lock(741060121)')
}

export async function distinctCounterNames(db: PoolClient, names: string[]) {
  const { rows: [result] } = await db.query<{ unique_names: boolean }>(
    `SELECT count(*) = count(DISTINCT ${counterKeySql('name')}) AS unique_names FROM unnest($1::text[]) names(name)`, [names])
  return result.unique_names
}

/**
 * Такой же счётчик на той же позиции (или тоже без позиции). Второй не создаём: двое на одной позиции
 * считают в один общий, каждый пик и так записан на того, кто нажал.
 */
export async function sameCounter(db: PoolClient, name: string, zoneId: string | null, except?: string) {
  return (await db.query<Counter & { people: string[] }>(`
    SELECT c.*, ARRAY(
      SELECT m.name FROM events e JOIN batches b ON b.id=e.batch_id JOIN members m ON m.id=e.actor
      WHERE b.counter_id=c.id AND e.kind='unit' AND e.recorded_at > now() - interval '12 hours'
      GROUP BY m.id, m.name ORDER BY min(e.recorded_at)
    ) AS people
    FROM counters c
    WHERE c.zone_id IS NOT DISTINCT FROM $2 AND ${counterKeySql('c.name')} = ${counterKeySql('$1')}
      AND ($3::uuid IS NULL OR c.id<>$3)
    ORDER BY c.owner_id IS NULL DESC, c.id LIMIT 1`, [name, zoneId, except ?? null])).rows[0]
}

/** «Считать вместе»: личный счётчик другого человека становится общим (настраивает его мастер). */
export async function joinCounter(db: PoolClient, actor: Member, counterId: string) {
  return (await db.query<Counter>(
    'UPDATE counters SET owner_id = CASE WHEN owner_id = $2 THEN owner_id END WHERE id=$1 RETURNING *',
    [counterId, actor.id])).rows[0]
}

export async function createCounters(db: PoolClient, actor: Member, names: string[], mode: CounterMode, target: number | null, scanReminder = false) {
  const counters: Counter[] = []
  for (const name of names) {
    const counter = (await db.query<Counter>(
      'INSERT INTO counters (id,name,target,mode,owner_id,scan_reminder) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
      [randomUUID(), name, target, mode, actor.role === 'operator' ? actor.id : null, mode !== 'set' && scanReminder],
    )).rows[0]
    await db.query('INSERT INTO batches (id,counter_id,number,target,mode) VALUES ($1,$2,1,$3,$4)',
      [randomUUID(), counter.id, target, mode])
    counters.push(counter)
  }
  return counters
}

export async function fillBatches(db: PoolClient, actor: Member, counterId: string, input: {
  batchId: string; modeVersion: number; close: boolean; count: number; defects: number; reason?: string; report?: DefectDetails; defectGroups?: DefectGroup[]; existingDefectType?: string
}) {
  await db.query('SELECT pg_advisory_xact_lock(741060114, hashtext($1))', [actor.id])
  const counter = (await db.query<Pick<Counter, 'name' | 'target' | 'scan_reminder'>>(
    'SELECT name,target,scan_reminder FROM counters WHERE id=$1 FOR UPDATE',
    [counterId],
  )).rows[0]
  if (!counter) throw new HttpError(404, 'Счётчик не найден.')
  const batch = await currentBatch(db, counterId)
  if (batch.id !== input.batchId || batch.modeVersion !== input.modeVersion) {
    throw new HttpError(409, 'Текущая партия изменилась. Откройте массовый ввод снова.')
  }
  if (batch.target === null || counter.target === null) throw new HttpError(409, 'Массовый ввод доступен для подсчёта по партиям.')
  const shift = (await db.query<{ id: string }>(`
    SELECT s.id FROM shifts s WHERE s.actor=$1 AND s.ended_at IS NULL
      AND (NOT $2::boolean OR NOT EXISTS (
        SELECT FROM shift_breaks b WHERE b.shift_id=s.id AND b.ended_at IS NULL
      ))`, [actor.id, input.close])).rows[0]
  if (!shift) {
    throw new HttpError(409, input.close ? 'Начните или продолжите смену перед закрытием партий.' : 'Начните смену перед заполнением партии.')
  }
  const count = input.close ? input.count : 1
  const remaining = Math.max(0, batch.target - batch.good - batch.defects)
  if (counter.scan_reminder && (remaining > 0 || count > 1)) {
    throw new HttpError(409, 'Новые изделия добавляйте через «+1» с номером.')
  }
  if (input.defects > remaining || (count > 1 && input.defects > counter.target)) {
    throw new HttpError(409, 'Новые единицы брака превышают свободное место в одной из партий.')
  }

  const groups = resolveDefectGroups(input.defects, input.defectGroups, input.report)
  const newDefectNote = input.defects > 0 ? input.report?.detail : undefined
  const firstDefectNote = [...new Set([batch.defects > 0 ? input.existingDefectType : undefined, newDefectNote].filter(Boolean))].join(' · ') || null

  const at = new Date()
  const firstTarget = batch.target
  const defaultTarget = counter.target
  const planned = Array.from({ length: count }, (_, index) => ({
    id: index === 0 ? batch.id : randomUUID(),
    number: batch.number + index,
    target: index === 0 ? firstTarget : defaultTarget,
    good: index === 0 ? batch.good : 0,
    defects: index === 0 ? batch.defects : 0,
    label: index === 0 ? batch.label : '',
    goodAdded: (index === 0 ? remaining : defaultTarget) - input.defects,
  }))
  await db.query(`UPDATE batches SET good=good+$9, defects=defects+$2,
    closed_at=CASE WHEN $3 THEN $4 ELSE closed_at END,
    closed_by=CASE WHEN $3 THEN $5 ELSE closed_by END,
    closer_name=CASE WHEN $3 THEN $6 ELSE closer_name END,
    closer_job=CASE WHEN $3 THEN $7 ELSE closer_job END,
    close_defect_note=CASE WHEN $3 THEN $8 ELSE close_defect_note END WHERE id=$1`,
  [batch.id, input.defects, input.close, at, actor.id, actor.name, actor.job, firstDefectNote, planned[0].goodAdded])

  if (input.close) {
    const next = { id: randomUUID(), number: batch.number + count, target: counter.target, closed: false }
    const rows = [...planned.slice(1).map(item => ({ ...item, closed: true })), next]
    await db.query(`INSERT INTO batches (id,counter_id,number,target,mode,good,defects,closed_at,closed_by,closer_name,closer_job,close_defect_note)
      SELECT id,$1,number,target,'batch', CASE WHEN closed THEN target-$2 ELSE 0 END, CASE WHEN closed THEN $2 ELSE 0 END,
        CASE WHEN closed THEN $3::timestamptz END, CASE WHEN closed THEN $4::text END,
        CASE WHEN closed THEN $5::text END, CASE WHEN closed THEN $6::text END, CASE WHEN closed THEN $8::text END
      FROM jsonb_to_recordset($7::jsonb) AS r(id uuid,number int,target int,closed boolean)`,
    [counterId, input.defects, at, actor.id, actor.name, actor.job, JSON.stringify(rows), newDefectNote ?? null])

    await db.query(`INSERT INTO events (id,batch_id,actor,kind,tapped_at)
      SELECT gen_random_uuid(),id,$2,'close',$3 FROM unnest($1::uuid[]) WITH ORDINALITY AS r(id,position)
      ORDER BY position`, [planned.map(item => item.id), actor.id, at])
  }

  const audit = planned.filter(item => item.goodAdded > 0 || input.defects > 0).flatMap(item => {
    const before = { label: item.label, target: item.target, good: item.good, defects: item.defects, mode: 'batch' as const }
    const after = { ...before, good: item.good + item.goodAdded, defects: item.defects + input.defects }
    return correctionRows(randomUUID(), item.id, before, after, groups)
  })
  await insertCorrectionRows(db, audit, {
    actor: actor.id, shift: shift.id, counterName: counter.name, action: 'add', recordedAt: at,
    reason: input.reason ?? (input.close ? 'Внесены и закрыты готовые партии' : 'Партия заполнена до нормы'),
  })
  return { filled: count, closed: input.close ? count : 0 }
}
