import { Pool, type PoolClient } from 'pg'
import type { Action, Batch, CountState, Counter, Member } from './types'

const globalDatabase = globalThis as typeof globalThis & { pikPool?: Pool }

export function database() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required')
  return globalDatabase.pikPool ??= new Pool({
    connectionString: process.env.DATABASE_URL, max: 10, connectionTimeoutMillis: 5000,
  })
}

export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message) }
}

export async function transaction<T>(run: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await database().connect()
  try {
    await db.query('BEGIN')
    const result = await run(db)
    await db.query('COMMIT')
    return result
  } catch (error) {
    await db.query('ROLLBACK')
    throw error
  } finally {
    db.release()
  }
}

export async function member(db: Pool | PoolClient, id: string, lock = false) {
  return (await db.query<Member>(`SELECT * FROM members WHERE id = $1${lock ? ' FOR SHARE' : ''}`, [id])).rows[0]
}

export async function countState(db: Pool | PoolClient, counterId: string, actor: string): Promise<CountState> {
  const result = await db.query<Batch & { unit: string[]; close: string[] }>(`
    SELECT b.id, b.number, b.label, b.target,
      b.good, b.defects, last.id AS "lastItem",
      COALESCE(last.defect, false) AS "lastItemDefect",
      ARRAY(SELECT e.tapped_at FROM events e JOIN batches p ON p.id = e.batch_id
        WHERE p.counter_id = b.counter_id AND e.actor = $2 AND e.kind = 'unit' ORDER BY e.seq DESC LIMIT 2) AS unit,
      ARRAY(SELECT e.tapped_at FROM events e JOIN batches p ON p.id = e.batch_id
        WHERE p.counter_id = b.counter_id AND e.actor = $2 AND e.kind = 'close' ORDER BY e.seq DESC LIMIT 2) AS close
    FROM batches b
    LEFT JOIN LATERAL (SELECT u.id, EXISTS (SELECT FROM events d WHERE d.item_id = u.id) AS defect
      FROM events u WHERE u.batch_id = b.id AND u.actor = $2 AND u.kind = 'unit'
      ORDER BY u.seq DESC LIMIT 1) last ON true
    WHERE b.counter_id = $1 AND b.closed_at IS NULL
  `, [counterId, actor])
  if (!result.rows[0]) throw new HttpError(404, 'Счётчик не найден')
  const { unit, close, ...batch } = result.rows[0]
  return { batch, unit, close }
}

export async function record(db: PoolClient, counterId: string, actor: Member, action: Action) {
  const counter = (await db.query<Pick<Counter, 'target'>>('SELECT target FROM counters WHERE id = $1 FOR UPDATE', [counterId])).rows[0]
  if (!counter) throw new HttpError(404, 'Счётчик не найден')
  const prior = (await db.query(`SELECT e.actor, e.batch_id, e.kind, e.item_id, b.counter_id
    FROM events e JOIN batches b ON b.id = e.batch_id WHERE e.id = $1`, [action.id])).rows[0]
  if (prior) {
    if (prior.counter_id !== counterId || prior.actor !== actor.id || prior.batch_id !== action.batchId ||
        prior.kind !== action.kind || prior.item_id !== (action.itemId ?? null)) {
      throw new HttpError(409, 'Идентификатор действия уже использован')
    }
    return countState(db, counterId, actor.id)
  }
  const { batch } = await countState(db, counterId, actor.id)
  if (batch.id !== action.batchId) throw new HttpError(409, 'Подсчёт изменился. Действие не учтено.')
  if (action.kind === 'unit' && batch.target !== null && batch.good >= batch.target) {
    throw new HttpError(409, 'Норма уже набрана. Штука не учтена.')
  }
  if (action.kind === 'defect' && (batch.lastItem !== action.itemId || batch.lastItemDefect)) {
    throw new HttpError(409, 'Брак можно отметить у последней годной штуки, которую вы добавили.')
  }
  if (action.kind === 'close') {
    if (batch.target === null) throw new HttpError(409, 'У поштучного счётчика нет партий.')
    if (batch.good !== batch.target) throw new HttpError(409, 'Норма ещё не набрана. Партия остаётся открытой.')
  }
  const tappedAt = new Date(Math.min(action.tappedAt, Date.now()))
  await db.query('INSERT INTO events (id, batch_id, actor, kind, item_id, tapped_at) VALUES ($1,$2,$3,$4,$5,$6)',
    [action.id, batch.id, actor.id, action.kind, action.itemId ?? null, tappedAt])
  if (action.kind === 'unit') await db.query('UPDATE batches SET good = good + 1 WHERE id = $1', [batch.id])
  if (action.kind === 'defect') {
    await db.query('UPDATE batches SET good = good - 1, defects = defects + 1 WHERE id = $1', [batch.id])
  }
  if (action.kind === 'close') {
    await db.query('UPDATE batches SET closed_at = clock_timestamp(), closed_by = $2, closer_name = $3, closer_job = $4 WHERE id = $1',
      [batch.id, actor.id, actor.name, actor.job])
    await db.query('INSERT INTO batches (id,counter_id,number,target) VALUES (gen_random_uuid(),$1,$2,$3)',
      [counterId, batch.number + 1, counter.target])
  }
  return countState(db, counterId, actor.id)
}
