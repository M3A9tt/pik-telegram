import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { countState, HttpError } from './db'
import type { Counter, CounterMode, DefectDetails, Member } from './types'

export async function once<T>(db: PoolClient, actor: string, id: string, kind: 'counters' | 'batches', input: object, run: () => Promise<T>) {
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

export async function createCounters(db: PoolClient, actor: Member, names: string[], mode: CounterMode, target: number | null, scanReminder = false) {
  const counters: Counter[] = []
  for (const name of names) {
    const counter = (await db.query<Counter>(
      'INSERT INTO counters (id,name,target,mode,owner_id,scan_reminder) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
      [randomUUID(), name, target, mode, actor.role === 'operator' ? actor.id : null, scanReminder],
    )).rows[0]
    await db.query('INSERT INTO batches (id,counter_id,number,target,mode) VALUES ($1,$2,1,$3,$4)',
      [randomUUID(), counter.id, target, mode])
    counters.push(counter)
  }
  return counters
}

export async function fillBatches(db: PoolClient, actor: Member, counterId: string, input: {
  batchId: string; modeVersion: number; close: boolean; count: number; defects: number; reason: string; report?: DefectDetails; existingDefectType?: string
}) {
  await db.query('SELECT pg_advisory_xact_lock(741060114, hashtext($1))', [actor.id])
  const counter = (await db.query<Pick<Counter, 'name' | 'target'>>(
    'SELECT name,target FROM counters WHERE id=$1 FOR UPDATE',
    [counterId],
  )).rows[0]
  if (!counter) throw new HttpError(404, 'Счётчик не найден.')
  const { batch, scanReminder } = await countState(db, counterId, actor, false)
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
  if (scanReminder && (remaining > 0 || count > 1)) {
    throw new HttpError(409, 'Новые изделия добавляйте через «+1» с номером.')
  }
  if (input.defects > remaining || (count > 1 && input.defects > counter.target)) {
    throw new HttpError(409, 'Новые единицы брака превышают свободное место в одной из партий.')
  }

  if (input.close && batch.defects > 0 && !input.existingDefectType) {
    throw new HttpError(400, 'Укажите тип уже записанного брака в текущей партии.')
  }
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

  const audit = planned.filter(item => item.goodAdded > 0 || input.defects > 0).map(item => {
    const before = { label: item.label, target: item.target, good: item.good, defects: item.defects, mode: 'batch' }
    const after = { ...before, good: item.good + item.goodAdded, defects: item.defects + input.defects }
    return { id: randomUUID(), batch_id: item.id, before_values: before, after_values: after, good_delta: after.good - before.good }
  })
  if (audit.length) {
    await db.query(`
      WITH planned AS (
        SELECT * FROM jsonb_to_recordset($1::jsonb)
          AS r(id uuid,batch_id uuid,before_values jsonb,after_values jsonb,good_delta int)
      ), created AS (
        INSERT INTO count_corrections
          (id,batch_id,editor,shift_id,counter_name,reason,before_values,after_values,action,defect_subject,defect_detail,recorded_at)
        SELECT id,batch_id,$2,$3,$4,$5,before_values,after_values,'add',$6,$7,$8 FROM planned
        RETURNING id
      )
      INSERT INTO count_correction_entries (correction_id,source_id,actor,source_at,good_delta,defects_delta)
      SELECT created.id,created.id,$2,$8,planned.good_delta,$9 FROM planned JOIN created USING (id)`,
    [JSON.stringify(audit), actor.id, shift.id, counter.name, input.reason, input.report?.subject, input.report?.detail, at, input.defects])
  }
  return { filled: count, closed: input.close ? count : 0 }
}
