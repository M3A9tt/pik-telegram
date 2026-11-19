import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { correctCount } from './corrections'
import { countState, HttpError, record } from './db'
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

export async function createCounters(db: PoolClient, actor: Member, names: string[], mode: CounterMode, target: number | null) {
  const counters: Counter[] = []
  for (const name of names) {
    const counter = (await db.query<Counter>(
      'INSERT INTO counters (id,name,target,mode,owner_id) VALUES ($1,$2,$3,$4,$5) RETURNING *',
      [randomUUID(), name, target, mode, actor.role === 'operator' ? actor.id : null],
    )).rows[0]
    await db.query('INSERT INTO batches (id,counter_id,number,target,mode) VALUES ($1,$2,1,$3,$4)',
      [randomUUID(), counter.id, target, mode])
    counters.push(counter)
  }
  return counters
}

export async function fillBatches(db: PoolClient, actor: Member, counterId: string, input: {
  batchId: string; modeVersion: number; close: boolean; count: number; defects: number; reason: string; report?: DefectDetails
}) {
  await db.query('SELECT pg_advisory_xact_lock(741060114, hashtext($1))', [actor.id])
  const locked = await db.query('SELECT id FROM counters WHERE id=$1 AND (owner_id IS NULL OR owner_id=$2) FOR UPDATE', [counterId, actor.id])
  if (!locked.rowCount) throw new HttpError(404, 'Счётчик не найден.')
  let { batch } = await countState(db, counterId, actor)
  if (batch.id !== input.batchId || batch.modeVersion !== input.modeVersion) {
    throw new HttpError(409, 'Текущая партия изменилась. Откройте массовый ввод снова.')
  }
  const shift = await db.query(`SELECT s.id FROM shifts s WHERE s.actor=$1 AND s.ended_at IS NULL
    AND (NOT $2::boolean OR NOT EXISTS (
      SELECT FROM shift_breaks b WHERE b.shift_id=s.id AND b.ended_at IS NULL
    ))`, [actor.id, input.close])
  if (!shift.rowCount) {
    throw new HttpError(409, input.close ? 'Начните или продолжите смену перед закрытием партий.' : 'Начните смену перед заполнением партии.')
  }

  const count = input.close ? input.count : 1
  for (let i = 0; i < count; i++) {
    if (batch.target === null) throw new HttpError(409, 'Массовый ввод доступен для подсчёта по партиям.')
    const good = batch.target - batch.good
    if (good || input.defects) {
      await correctCount(db, actor, batch.id, {
        action: 'add', requestId: randomUUID(), reason: input.reason, report: input.report,
        amounts: { good, defects: input.defects },
        expected: { ...batch, closed: false },
      })
    }
    if (input.close) {
      const next = await record(db, counterId, actor, {
        id: randomUUID(), batchId: batch.id, modeVersion: batch.modeVersion, kind: 'close', tappedAt: Date.now(),
      })
      batch = next.batch
    }
  }
  return { filled: count, closed: input.close ? count : 0 }
}
