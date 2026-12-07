import type { Pool } from 'pg'
import type { Member } from './types'
import { currentRollCall, rollCallReportText } from './roll-call'
import { hours, reportWindow, telegramSend, workshopMessage, yesterday } from './workshop-delivery'
import { workshopReport } from './workshop'

const moscowOffset = 3 * 3_600_000
const note = 'Пробная сводка — пришла только вам, другим ничего не отправлено.'

/** Последнее «окно» сводки цеха на сегодня (МСК), даже в выходные и вне расписания. */
export function sampleWindow(now: Date) {
  const moscow = new Date(now.getTime() + moscowOffset)
  const hour = [...hours].reverse().find(item => moscow.getUTCHours() >= item) ?? hours[0]
  const day = moscow.toISOString().slice(0, 10)
  const at = Date.parse(day + 'T' + String(hour).padStart(2, '0') + ':05:00+03:00')
  // reportWindow сам отбрасывает выходные — берём будний день с тем же временем, а дату подставляем обратно.
  let probe = new Date(at)
  while (!reportWindow(probe)) probe = new Date(probe.getTime() - 86_400_000)
  const window = reportWindow(probe)!
  const start = new Date(day + 'T00:00:00+03:00').getTime()
  const iso = (h: number) => new Date(start + h * 3_600_000).toISOString()
  return { ...window, day, start: iso(0), from: iso(window.previous), to: iso(window.hour) }
}

/** Перекличка для примера: сегодняшняя, если была, иначе — по тем, кто сейчас на смене. Никому, кроме запросившего, не пишет. */
async function rollCallSample(db: Pool, member: Member, now: Date) {
  const call = await currentRollCall(db)
  if (call) return rollCallReportText(call)
  const people = (await db.query<{ id: string; name: string; markedAt: string | null }>(`
    SELECT m.id, m.name, (SELECT min(s.started_at) FROM shifts s WHERE s.actor=m.id AND s.ended_at IS NULL) AS "markedAt"
    FROM members m WHERE m.active AND m.role IN ('operator','master','admin') AND m.id<>$1
    ORDER BY 3 NULLS LAST, m.name`, [member.id])).rows
  const markedAt = now.toISOString()
  return rollCallReportText({ startedAt: new Date(now.getTime() - 120_000).toISOString(), deadline: markedAt,
    people: people.map(person => ({ ...person, markedAt: person.markedAt ? markedAt : null })) })
}

/** Присылает запросившему обе сводки мастера: итог переклички и сводку цеха (с итогом вчерашнего дня). */
export async function sendSampleReports(db: Pool, member: Member, now = new Date(), send = telegramSend) {
  const window = sampleWindow(now)
  const report = { from: window.start, to: window.to }
  const [daily, interval, before, roll] = await Promise.all([
    workshopReport(db, report),
    window.previous ? workshopReport(db, { ...report, from: window.from }) : undefined,
    yesterday(db, window.day),
    rollCallSample(db, member, now),
  ])
  const deliver = (text: string) => send(member.id, note + '\n\n' + text).catch(() => 'uncertain' as const)
  const results = [await deliver(roll), await deliver(workshopMessage(window, interval ?? daily, daily) + '\n\n' + before)]
  return { sent: results.filter(result => result === 'sent').length, results }
}
