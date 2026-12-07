import type { Pool, PoolClient } from 'pg'
import { HttpError } from './db'
import type { Member } from './types'
import { telegramSend } from './workshop-delivery'
import { telegramAppUrl } from './site'

const rollWindow = "interval '2 minutes'"
type DB = Pool | PoolClient

export type RollCall = {
  id: string; startedBy: string; startedAt: string; deadline: string; reportedAt: string | null
  people: { id: string; name: string; markedAt: string | null }[]
}

const time = (at: Date | string) => new Date(at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' })

/** Последняя перекличка за сегодня (МСК) с отметками. Кого звали — все, кто считает, кроме начавшего. */
export async function currentRollCall(db: DB): Promise<RollCall | null> {
  const call = (await db.query<{ id: string; started_by: string; started_at: Date; deadline: Date; reported_at: Date | null; starter: string }>(`
    SELECT r.*, m.name AS starter FROM roll_calls r JOIN members m ON m.id=r.started_by
    WHERE (r.started_at AT TIME ZONE 'Europe/Moscow')::date = (now() AT TIME ZONE 'Europe/Moscow')::date
    ORDER BY r.started_at DESC LIMIT 1`)).rows[0]
  if (!call) return null
  const people = (await db.query<{ id: string; name: string; markedAt: string | null }>(`
    SELECT m.id, m.name, k.marked_at AS "markedAt" FROM members m
    LEFT JOIN roll_call_marks k ON k.roll_call_id=$1 AND k.member_id=m.id
    WHERE m.active AND m.role IN ('operator','master','admin') AND m.id<>$2
    ORDER BY k.marked_at NULLS LAST, m.name`, [call.id, call.started_by])).rows
  return { id: call.id, startedBy: call.starter, startedAt: call.started_at.toISOString(), deadline: call.deadline.toISOString(),
    reportedAt: call.reported_at?.toISOString() ?? null, people }
}

export async function startRollCall(db: PoolClient, starter: Member) {
  const running = (await db.query("SELECT 1 FROM roll_calls WHERE deadline > now() LIMIT 1")).rowCount
  if (running) throw new HttpError(409, 'Перекличка уже идёт.')
  const { rows: [call] } = await db.query<{ id: string; deadline: Date }>(
    `INSERT INTO roll_calls (started_by, deadline) VALUES ($1, clock_timestamp() + ${rollWindow}) RETURNING id, deadline`, [starter.id])
  // Кто уже начал смену сегодня — отмечен сразу.
  await db.query(`INSERT INTO roll_call_marks (roll_call_id, member_id)
    SELECT $1, s.actor FROM shifts s WHERE s.ended_at IS NULL AND s.actor<>$2 ON CONFLICT DO NOTHING`, [call.id, starter.id])
  return call
}

/** Рассылка в бот: «Перекличка — отметьтесь до HH:MM». Тем, кто уже на смене, не пишем. */
export async function announceRollCall(db: DB, id: string) {
  const call = await currentRollCall(db)
  if (!call || call.id !== id || !process.env.TELEGRAM_BOT_TOKEN) return 0
  const link = telegramAppUrl()
  const text = `Перекличка от ${call.startedBy}. Откройте «Пик» и нажмите «Я на месте» до ${time(call.deadline)}.`
  const results = await Promise.allSettled(call.people.filter(person => !person.markedAt)
    .map(person => telegramSend(person.id, text, link ? { text: 'Открыть «Пик»', url: link } : undefined)))
  return results.filter(result => result.status === 'fulfilled' && result.value === 'sent').length
}

export async function markRollCall(db: PoolClient, member: Member) {
  const call = (await db.query<{ id: string; deadline: Date; reported_at: Date | null; started_by: string }>(`
    SELECT id, deadline, reported_at, started_by FROM roll_calls
    WHERE (started_at AT TIME ZONE 'Europe/Moscow')::date = (now() AT TIME ZONE 'Europe/Moscow')::date
    ORDER BY started_at DESC LIMIT 1`)).rows[0]
  if (!call) throw new HttpError(404, 'Переклички сегодня не было.')
  const inserted = (await db.query(`INSERT INTO roll_call_marks (roll_call_id, member_id) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING marked_at`,
    [call.id, member.id])).rows[0] as { marked_at: Date } | undefined
  // Отметился после итога — мастеру короткое сообщение «опоздал».
  if (inserted && call.reported_at && call.started_by !== member.id && process.env.TELEGRAM_BOT_TOKEN) {
    await telegramSend(call.started_by, `Отметился позже: ${member.name} · ${time(inserted.marked_at)}`).catch(() => undefined)
  }
}

/** Текст итога переклички — тот же, что уходит мастеру. */
export function rollCallReportText(call: Pick<RollCall, 'startedAt' | 'deadline' | 'people'>) {
  const on = call.people.filter(person => person.markedAt && Date.parse(person.markedAt) <= Date.parse(call.deadline))
  const missing = call.people.filter(person => !person.markedAt)
  return [`Перекличка ${time(call.startedAt)}: на месте ${on.length} из ${call.people.length}.`,
    ...(missing.length ? ['', 'Не отметились (опоздали или не пришли):', ...missing.map(person => `• ${person.name}`)] : ['', 'Отметились все.']),
    '', 'Кто отметится позже — придёт отдельным сообщением.'].join('\n')
}

/** Итог переклички мастеру — ровно один раз, как только прошли две минуты. Вызывается на любом опросе смены. */
export async function reportRollCalls(db: Pool) {
  const due = (await db.query<{ id: string; started_by: string }>(`
    UPDATE roll_calls SET reported_at=clock_timestamp() WHERE reported_at IS NULL AND deadline<=now() RETURNING id, started_by`)).rows
  for (const call of due) {
    const current = await currentRollCall(db)
    if (!current || current.id !== call.id) continue
    const text = rollCallReportText(current)
    if (process.env.TELEGRAM_BOT_TOKEN) await telegramSend(call.started_by, text).catch(() => undefined)
  }
  return due.length
}

export type MyRollCall = { id: string; startedBy: string; deadline: string; invited: boolean; markedAt: string | null }

/** Перекличка глазами сотрудника — одним запросом. Возвращает только недавнюю (до часа после срока). */
export async function myRollCall(db: DB, memberId: string): Promise<MyRollCall | null> {
  const { rows: [call] } = await db.query<MyRollCall>(`
    SELECT r.id, m.name AS "startedBy", r.deadline,
      (r.started_by<>$1 AND EXISTS (SELECT FROM members x WHERE x.id=$1 AND x.active AND x.role IN ('operator','master','admin'))) AS invited,
      k.marked_at AS "markedAt"
    FROM roll_calls r JOIN members m ON m.id=r.started_by
    LEFT JOIN roll_call_marks k ON k.roll_call_id=r.id AND k.member_id=$1
    WHERE r.deadline > now() - interval '1 hour'
    ORDER BY r.started_at DESC LIMIT 1`, [memberId])
  return call ?? null
}

// Есть ли сейчас перекличка — кэш на экземпляр сервера, чтобы опрос смены не ходил в базу лишний раз.
let recentCheckedAt = 0
let recent = false
export async function recentRollCall(db: DB) {
  if (Date.now() - recentCheckedAt > 10_000) {
    recent = Boolean((await db.query("SELECT 1 FROM roll_calls WHERE deadline > now() - interval '1 hour' LIMIT 1")).rowCount)
    recentCheckedAt = Date.now()
  }
  return recent
}
export function rollCallStarted() { recent = true; recentCheckedAt = Date.now() }
