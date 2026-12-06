import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { HttpError } from './db'
import type { Member } from './types'

// Таблица станций по ссылке: только чтение, без Telegram. Без имён и номеров сотрудников:
// по ссылке видны часы, количество, брак и причины просадки.

const moscow = `'Europe/Moscow'`
export const boardDays = 31

export type BoardLink = { token: string; createdAt: string; createdBy: string | null }
export type BoardCell = { counterId: string; hourStart: string; good: number; defects: number; notes: string[] }
export type PublicBoard = {
  day: string; today: string; earliest: string; updatedAt: string
  counters: { id: string; name: string; zone: string | null }[]
  cells: BoardCell[]
}

export async function boardLink(db: Pool | PoolClient) {
  return (await db.query<BoardLink>(`
    SELECT l.token, l.created_at AS "createdAt", m.name AS "createdBy"
    FROM station_board_links l LEFT JOIN members m ON m.id = l.created_by
    WHERE l.revoked_at IS NULL`)).rows[0] ?? null
}

/** Открывает доступ по новой ссылке. Прежняя ссылка перестаёт работать. */
export async function openBoard(db: PoolClient, admin: Member) {
  await db.query('UPDATE station_board_links SET revoked_at=now() WHERE revoked_at IS NULL')
  await db.query('INSERT INTO station_board_links (id, token, created_by) VALUES ($1,$2,$3)',
    [randomUUID(), randomBytes(18).toString('base64url'), admin.id])
  return boardLink(db)
}

export async function closeBoard(db: PoolClient) {
  await db.query('UPDATE station_board_links SET revoked_at=now() WHERE revoked_at IS NULL')
}

export async function publicBoard(db: Pool | PoolClient, token: string, day: string | null): Promise<PublicBoard> {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) throw new HttpError(404, 'Ссылка на таблицу отключена или устарела. Попросите у администратора новую.')
  const { rows: [link] } = await db.query<{ today: string; earliest: string }>(`
    SELECT to_char((now() AT TIME ZONE ${moscow})::date, 'YYYY-MM-DD') AS today,
      to_char((now() AT TIME ZONE ${moscow})::date - ${boardDays - 1}, 'YYYY-MM-DD') AS earliest
    FROM station_board_links WHERE token=$1 AND revoked_at IS NULL`, [token])
  if (!link) throw new HttpError(404, 'Ссылка на таблицу отключена или устарела. Попросите у администратора новую.')
  const chosen = day && /^\d{4}-\d{2}-\d{2}$/.test(day) && day >= link.earliest && day <= link.today ? day : link.today
  const { rows } = await db.query<BoardCell & { counterName: string; zone: string | null }>(`
    SELECT e.counter_id AS "counterId", c.name AS "counterName", z.name AS zone, e.hour_start AS "hourStart",
      sum(e.good)::int AS good, sum(e.defects)::int AS defects,
      coalesce(array_agg(e.note ORDER BY e.recorded_at) FILTER (WHERE e.note <> ''), '{}') AS notes
    FROM station_entries e JOIN counters c ON c.id = e.counter_id LEFT JOIN zones z ON z.id = c.zone_id
    WHERE e.removed_at IS NULL
      AND e.hour_start >= ($1::date::timestamp AT TIME ZONE ${moscow})
      AND e.hour_start < (($1::date + 1)::timestamp AT TIME ZONE ${moscow})
    GROUP BY e.counter_id, c.name, z.name, e.hour_start
    ORDER BY e.hour_start, c.name`, [chosen])
  const counters = new Map<string, PublicBoard['counters'][number]>()
  for (const row of rows) counters.set(row.counterId, { id: row.counterId, name: row.counterName, zone: row.zone })
  return {
    day: chosen, today: link.today, earliest: link.earliest, updatedAt: new Date().toISOString(),
    counters: [...counters.values()].sort((a, b) => a.name.localeCompare(b.name, 'ru')),
    cells: rows.map(({ counterId, hourStart, good, defects, notes }) => ({ counterId, hourStart, good, defects, notes })),
  }
}
