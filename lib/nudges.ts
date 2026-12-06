import type { Pool, PoolClient } from 'pg'
import { HttpError } from './db'
import { nudgeAnswers, nudgeTexts, type Member, type Nudge, type NudgeKind } from './types'
import { telegramSend } from './workshop-delivery'
import { telegramAppUrl } from './site'

type DB = Pool | PoolClient

const columns = `n.id, n.member_id AS "memberId", n.kind, n.text, n.sent_at AS "sentAt", n.delivery,
  n.answer, n.answered_at AS "answeredAt", s.name AS sender`

/** Отправляет просьбу каждому: запись, затем бот. Одну и ту же просьбу тому же человеку — не чаще раза в 3 минуты. */
export async function sendNudges(db: Pool, sender: Member, memberIds: string[], kind: NudgeKind, custom?: string) {
  const text = kind === 'custom' ? custom?.trim() : nudgeTexts[kind]
  if (!text) throw new HttpError(400, 'Напишите, что передать.')
  const { rows } = await db.query<{ id: string; member_id: string }>(`
    INSERT INTO nudges (sender, member_id, kind, text)
    SELECT $1, m.id, $3, $4 FROM members m
    WHERE m.id = ANY($2::text[]) AND m.active AND m.id <> $1 AND NOT EXISTS (
      SELECT FROM nudges x WHERE x.member_id=m.id AND x.kind=$3 AND x.answered_at IS NULL AND x.sent_at > now() - interval '3 minutes')
    RETURNING id, member_id`, [sender.id, memberIds, kind, text])
  const link = telegramAppUrl()
  if (process.env.TELEGRAM_BOT_TOKEN) await Promise.all(rows.map(async row => {
    const delivery = await telegramSend(row.member_id, `${sender.name}: ${text}\n\nОтветьте в «Пике».`,
      link ? { text: 'Открыть «Пик»', url: link } : undefined).catch(() => 'uncertain' as const)
    await db.query('UPDATE nudges SET delivery=$2 WHERE id=$1', [row.id, delivery])
  }))
  return rows.length
}

/** Последняя просьба каждому за сегодня (МСК) — мастер видит, кого уже позвал и что ответили. */
export async function todayNudges(db: DB) {
  return (await db.query<Nudge>(`
    SELECT DISTINCT ON (n.member_id) ${columns} FROM nudges n JOIN members s ON s.id=n.sender
    WHERE n.sent_at >= ((now() AT TIME ZONE 'Europe/Moscow')::date)::timestamp AT TIME ZONE 'Europe/Moscow'
    ORDER BY n.member_id, n.sent_at DESC`)).rows
}

/** Сотруднику: последняя просьба без ответа за 3 часа. Идёт вместе с опросом смены. */
export async function myNudge(db: DB, memberId: string) {
  return (await db.query<Nudge>(`
    SELECT ${columns} FROM nudges n JOIN members s ON s.id=n.sender
    WHERE n.member_id=$1 AND n.answered_at IS NULL AND n.sent_at > now() - interval '3 hours'
    ORDER BY n.sent_at DESC LIMIT 1`, [memberId])).rows[0] ?? null
}

/** Ответ сотрудника. Мастеру — короткое сообщение в бот, особенно если нужна помощь. */
export async function answerNudge(db: Pool, member: Member, id: string, answer: 'ok' | 'help') {
  const { rows: [nudge] } = await db.query<{ sender: string; kind: NudgeKind }>(`
    UPDATE nudges SET answer=$3, answered_at=clock_timestamp()
    WHERE id=$1 AND member_id=$2 AND answered_at IS NULL RETURNING sender, kind`, [id, member.id, answer])
  if (!nudge) throw new HttpError(404, 'На эту просьбу уже ответили.')
  if (process.env.TELEGRAM_BOT_TOKEN) {
    const reply = answer === 'help' ? 'нужна помощь' : `«${nudgeAnswers[nudge.kind]}»`
    await telegramSend(nudge.sender, `${member.name}: ${reply}`).catch(() => undefined)
  }
}
