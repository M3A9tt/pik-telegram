import type { Pool, PoolClient } from 'pg'
import { HttpError } from './db'
import type { Member } from './types'

export type AttendanceRow = {
  id: string; name: string; job: string; present: boolean | null
  shiftStartedAt: string | null; zoneCode: string | null; taps: number; rollCallAt?: string | null
}

const moscowDay = (at = Date.now()) => new Date(at + 3 * 3_600_000).toISOString().slice(0, 10)

/** Люди, которые считают (операторы, мастера, администраторы), с отметкой явки и тем, что видно по смене. */
export async function attendance(db: Pool | PoolClient, day = moscowDay()) {
  return (await db.query<AttendanceRow>(`
    WITH bounds AS (SELECT ($1::date)::timestamp AT TIME ZONE 'Europe/Moscow' AS lo, ($1::date + 1)::timestamp AT TIME ZONE 'Europe/Moscow' AS hi)
    SELECT m.id, m.name, m.job, a.present,
      (SELECT min(s.started_at) FROM shifts s, bounds WHERE s.actor=m.id AND s.started_at >= lo AND s.started_at < hi) AS "shiftStartedAt",
      (SELECT z.code FROM shifts s JOIN zones z ON z.id=s.zone_id, bounds WHERE s.actor=m.id AND s.started_at >= lo AND s.started_at < hi
        ORDER BY s.started_at DESC LIMIT 1) AS "zoneCode",
      (SELECT count(*)::int FROM events e, bounds WHERE e.actor=m.id AND e.recorded_at >= lo AND e.recorded_at < hi) AS taps,
      (SELECT min(k.marked_at) FROM roll_call_marks k JOIN roll_calls r ON r.id=k.roll_call_id, bounds
        WHERE k.member_id=m.id AND r.started_at >= lo AND r.started_at < hi) AS "rollCallAt"
    FROM members m LEFT JOIN attendance a ON a.member_id=m.id AND a.day=$1::date
    WHERE m.active AND m.role IN ('operator','master','admin')
    ORDER BY (a.present IS NOT FALSE AND (a.present OR EXISTS (SELECT FROM shifts s, bounds WHERE s.actor=m.id AND s.started_at >= lo AND s.started_at < hi))) DESC, m.name
  `, [day])).rows
}

export async function markAttendance(db: PoolClient, editor: Member, day: string, memberId: string, present: boolean | null) {
  if (!(await db.query('SELECT 1 FROM members WHERE id=$1', [memberId])).rowCount) throw new HttpError(404, 'Сотрудник не найден.')
  if (present === null) await db.query('DELETE FROM attendance WHERE day=$1 AND member_id=$2', [day, memberId])
  else await db.query(`INSERT INTO attendance (day, member_id, present, marked_by) VALUES ($1,$2,$3,$4)
    ON CONFLICT (day, member_id) DO UPDATE SET present=EXCLUDED.present, marked_by=EXCLUDED.marked_by, marked_at=clock_timestamp()`,
    [day, memberId, present, editor.id])
}

/** Текст сводки по явке для Telegram. Отметка мастера важнее смены: «вышел» без смены — значит, ещё не отметился. */
export function attendanceText(day: string, rows: AttendanceRow[]) {
  const came = rows.filter(row => row.present === true || (row.present === null && (row.shiftStartedAt || row.rollCallAt)))
  const absent = rows.filter(row => row.present === false)
  const unknown = rows.filter(row => row.present === null && !row.shiftStartedAt && !row.rollCallAt)
  const noShift = came.filter(row => !row.shiftStartedAt)
  const time = (at: string) => new Date(at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' })
  const date = new Date(day + 'T12:00:00+03:00').toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', timeZone: 'Europe/Moscow' })
  const zones = new Map<string, number>()
  for (const row of came) if (row.zoneCode) zones.set(row.zoneCode, (zones.get(row.zoneCode) ?? 0) + 1)
  const lines = [`Явка ${date}: вышли ${came.length} из ${rows.length}.`]
  if (zones.size) lines.push('По позициям: ' + [...zones].map(([code, count]) => `${code} ${count}`).join(', ') + '.')
  if (came.length) lines.push('', 'Вышли:', ...came.map(row => `• ${row.name}${row.zoneCode ? ` · ${row.zoneCode}` : ''}${row.shiftStartedAt ? ` · смена с ${time(row.shiftStartedAt)}` : ' · смену не начал'}`))
  if (absent.length) lines.push('', 'Нет:', ...absent.map(row => `• ${row.name}`))
  if (unknown.length) lines.push('', 'Не отмечены:', ...unknown.map(row => `• ${row.name}`))
  if (noShift.length) lines.push('', `Вышли, но не начали смену в «Пике»: ${noShift.length}.`)
  return lines.join('\n')
}

export { moscowDay }
