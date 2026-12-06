import { createPublicKey, verify } from 'node:crypto'
import type { Pool } from 'pg'
import { workshopReport } from './workshop'
import type { WorkshopReport, WorkshopTotals } from './types'
import { browserUrl } from './site'

const issuer = 'https://token.actions.githubusercontent.com'
const workflow = 'M3A9tt/pik-telegram/.github/workflows/workshop-reports.yml@refs/heads/main'
const audience = 'pik-workshop-reports'

export async function validWorkshopScheduler(header: string | null) {
  try {
    const token = /^Bearer ([A-Za-z0-9_.-]{1,12000})$/.exec(header ?? '')?.[1]
    if (!token) return false
    const [head, body, signature, extra] = token.split('.')
    if (!head || !body || !signature || extra) return false
    const { alg, kid } = JSON.parse(Buffer.from(head, 'base64url').toString())
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString())
    const now = Math.floor(Date.now() / 1000)
    if (alg !== 'RS256' || typeof kid !== 'string' || claims.iss !== issuer || claims.aud !== audience ||
        claims.repository_id !== '1463880082' || claims.workflow_ref !== workflow ||
        !['schedule', 'workflow_dispatch'].includes(claims.event_name) ||
        !Number.isFinite(claims.exp) || claims.exp <= now || !Number.isFinite(claims.nbf) || claims.nbf > now) return false
    const keys = await fetch(issuer + '/.well-known/jwks', { signal: AbortSignal.timeout(5000) })
    if (!keys.ok) return false
    const { keys: entries } = await keys.json()
    const key = entries.find((entry: { kid: string; kty: string }) => entry.kid === kid && entry.kty === 'RSA')
    return Boolean(key && verify('RSA-SHA256', Buffer.from(head + '.' + body), createPublicKey({ key, format: 'jwk' }),
      Buffer.from(signature, 'base64url')))
  } catch {
    return false
  }
}

/** Получает ли сотрудник (алиас таблицы members) сводки цеха: подписался сам или он мастер и не отключал. */
export const receivesWorkshop = (m: string) => `(EXISTS (SELECT FROM workshop_subscribers s WHERE s.member_id=${m}.id)
  OR (${m}.role='master' AND NOT EXISTS (SELECT FROM workshop_optouts o WHERE o.member_id=${m}.id)))`

export const hours = [11, 13, 16, 18]
const moscowOffset = 3 * 3_600_000
const format = new Intl.NumberFormat('ru-RU')
const units = (n: number) => format.format(n)

export function reportWindow(now: Date) {
  const moscow = new Date(now.getTime() + moscowOffset)
  if (moscow.getUTCDay() === 0 || moscow.getUTCDay() === 6) return
  const minute = moscow.getUTCHours() * 60 + moscow.getUTCMinutes()
  // Delayed scheduler runs can still send the original, fixed-time report.
  const index = hours.findIndex(hour => minute >= hour * 60 && minute < hour * 60 + 50)
  if (index < 0) return
  const day = moscow.toISOString().slice(0, 10)
  const at = (hour: number) => new Date(Date.parse(day + 'T00:00:00+03:00') + hour * 3_600_000).toISOString()
  return { day, hour: hours[index], previous: hours[index - 1] ?? 0, start: at(0), from: at(hours[index - 1] ?? 0), to: at(hours[index]) }
}

const time = (hour: number) => String(hour).padStart(2, '0') + ':00'
function figures(totals: WorkshopTotals) {
  return [
    `Штуки: годные ${units(totals.good)} · брак ${units(totals.defects)}`,
    ...(totals.setsGood || totals.setsDefects ? [`Комплекты: годные ${units(totals.setsGood)} · брак ${units(totals.setsDefects)}`] : []),
    `Закрыто партий: ${units(totals.closed)}`,
  ].join('\n')
}

export function workshopMessage(window: NonNullable<ReturnType<typeof reportWindow>>, interval: WorkshopReport, daily: WorkshopReport) {
  const date = window.day.split('-').reverse().join('.')
  const recent = new Map(interval.counters.map(counter => [counter.id, counter]))
  const byCounter = daily.counters.slice(0, 8).map(counter => {
    const current = recent.get(counter.id)
    const counts = (values?: WorkshopTotals) => {
      const pieces = `${units(values?.good ?? 0)}/${units(values?.defects ?? 0)}`
      return counter.setsGood || counter.setsDefects
        ? pieces + `, комплекты ${units(values?.setsGood ?? 0)}/${units(values?.setsDefects ?? 0)}`
        : pieces
    }
    return `${counter.name}
  Интервал ${counts(current)} · день ${counts(counter)}`
  })
  return [`Пик · ${window.hour === 18 ? 'Итоги дня' : 'Сводка цеха'} · ${date}, ${time(window.hour)} МСК`,
    `За ${time(window.previous)}–${time(window.hour)}
${figures(interval.totals)}`,
    `С начала дня
${figures(daily.totals)}`,
    ...(byCounter.length ? ['По счётчикам · годные/брак\n' + byCounter.join('\n') +
      (daily.counters.length > byCounter.length ? `
Ещё счётчиков: ${daily.counters.length - byCounter.length}` : '')] : []),
    'Открыть «Пик» в браузере · ' + browserUrl,
  ].join('\n\n')
}

export async function deliverWorkshopReport(db: Pool, now = new Date(), send = telegramSend) {
  const window = reportWindow(now)
  if (!window) return { sent: 0, retry: 0, blocked: 0, uncertain: 0 }
  const { rows: recipients } = await db.query<{ id: string }>(`
    SELECT m.id FROM members m
    WHERE m.active AND m.role IN ('admin','master','viewer') AND ${receivesWorkshop('m')} AND NOT EXISTS (
      SELECT FROM workshop_deliveries d WHERE d.member_id=m.id AND d.day=$1 AND d.hour=$2 AND d.state<>'retry'
    ) ORDER BY m.id
  `, [window.day, window.hour])
  const stats = { sent: 0, retry: 0, blocked: 0, uncertain: 0 }
  if (!recipients.length) return stats
  const report = { from: window.start, to: window.to }
  const [daily, interval] = await Promise.all([
    workshopReport(db, report),
    window.previous ? workshopReport(db, { ...report, from: window.from }) : undefined,
  ])
  const text = workshopMessage(window, interval ?? daily, daily) +
    (window.hour === hours[0] ? '\n\n' + await yesterday(db, window.day) : '')
  for (let offset = 0; offset < recipients.length; offset += 10) {
    await Promise.all(recipients.slice(offset, offset + 10).map(async ({ id }) => {
      const key = [window.day, window.hour, id]
      const claimed = await db.query(`
        INSERT INTO workshop_deliveries(day,hour,member_id,state)
        SELECT $1,$2,$3,'sending' WHERE EXISTS (
          SELECT FROM members m
          WHERE m.id=$3 AND m.active AND m.role IN ('admin','master','viewer') AND ${receivesWorkshop('m')}
        )
        ON CONFLICT (day,hour,member_id) DO UPDATE SET state='sending',updated_at=now()
        WHERE workshop_deliveries.state='retry' RETURNING member_id
      `, key)
      if (!claimed.rowCount) return
      const result = await send(id, text).catch(() => 'uncertain' as const)
      await db.query('UPDATE workshop_deliveries SET state=$4,updated_at=now() WHERE day=$1 AND hour=$2 AND member_id=$3',
        [...key, result])
      stats[result]++
    }))
  }
  return stats
}

/** Первая сводка дня дополняется итогом прошлого рабочего дня: выпуск, брак, доля внесённого вручную, хвосты. */
export async function yesterday(db: Pool, day: string) {
  const date = new Date(day + 'T12:00:00Z')
  do date.setUTCDate(date.getUTCDate() - 1); while (date.getUTCDay() === 0 || date.getUTCDay() === 6)
  const previous = date.toISOString().slice(0, 10)
  const from = new Date(previous + 'T00:00:00+03:00').toISOString(), to = new Date(Date.parse(from) + 86_400_000).toISOString()
  const [report, { rows: [tails] }] = await Promise.all([workshopReport(db, { from, to }), db.query<{ auto: number; repair: number }>(`
    SELECT (SELECT count(*)::int FROM shifts WHERE closed_by_schedule AND started_at >= $1 AND started_at < $2) AS auto,
      (SELECT count(*)::int FROM (SELECT DISTINCT ON (defect_number, unit) status FROM defect_workflow
        ORDER BY defect_number, unit, version DESC) w WHERE w.status='repair') AS repair`, [from, to])])
  const all = (report.manual?.manual ?? 0) + (report.manual?.tapped ?? 0)
  const made = report.totals.good + report.totals.defects
  return [`Вчера, ${previous.split('-').reverse().slice(0, 2).join('.')}`,
    `Выпуск: годные ${units(report.totals.good)} · брак ${units(report.totals.defects)}` +
      (made ? ` (${Math.round(report.totals.defects / made * 100)}%)` : ''),
    ...(all ? [`Внесено вручную: ${Math.round((report.manual?.manual ?? 0) / all * 100)}% от подсчёта`] : []),
    ...(tails.auto ? [`Смен не закрыли сами: ${tails.auto} (закрылись по расписанию)`] : []),
    ...(tails.repair ? [`Ждут ремонта сейчас: ${tails.repair}`] : []),
  ].join('\n')
}

/** За 20 минут до конца смены по расписанию — одно напоминание в бот тем, у кого смена ещё открыта. */
export async function remindShiftEnds(db: Pool, send = telegramSend) {
  const { rows } = await db.query<{ id: string; actor: string; planned_end: Date }>(`
    UPDATE shifts s SET reminded_for = s.planned_end FROM members m
    WHERE m.id = s.actor AND m.active AND s.ended_at IS NULL
      AND s.planned_end > now() AND s.planned_end <= now() + interval '20 minutes'
      AND s.reminded_for IS DISTINCT FROM s.planned_end
    RETURNING s.id, s.actor, s.planned_end
  `)
  let sent = 0
  for (const shift of rows) {
    const end = shift.planned_end.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' })
    const result = await send(shift.actor, `Смена закроется в ${end}.\n\nЕщё работаете — откройте «Пик» и нажмите «Ещё час». ` +
      'Если считаете в последние 10 минут смены, она продлится сама.').catch(() => 'uncertain' as const)
    if (result === 'sent') sent++
  }
  return sent
}

export async function telegramSend(chat: string, text: string, button?: { text: string; url: string }): Promise<'sent' | 'retry' | 'blocked' | 'uncertain'> {
  const token = process.env.TELEGRAM_BOT_TOKEN
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN is missing')
  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(6000),
    body: JSON.stringify({ chat_id: chat, text, link_preview_options: { is_disabled: true },
      ...(button && { reply_markup: { inline_keyboard: [[button]] } }) }),
  })
  const result = await response.json()
  if (result.ok === true) return 'sent'
  if (result.error_code === 403 || result.error_code === 400) return 'blocked'
  if (result.error_code === 429) return 'retry'
  return 'uncertain'
}
