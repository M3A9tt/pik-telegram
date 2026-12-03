import type { Pool, PoolClient } from 'pg'
import { HttpError } from './db'
import type { Zone, ZoneKind } from './types'

const columns = `id, code, name, kind, repair_zone AS "repairZone", position, archived`

export async function listZones(db: Pool | PoolClient) {
  return (await db.query<Zone>(`SELECT ${columns} FROM zones ORDER BY position, code`)).rows
}

export async function saveZone(db: PoolClient, input: {
  id?: string; code: string; name: string; kind: ZoneKind; repairZone: string | null; position: number; archived: boolean
}) {
  if (input.repairZone && input.repairZone === input.id) throw new HttpError(400, 'Позиция не может быть своим ремонтом.')
  if (input.repairZone) {
    const repair = (await db.query('SELECT kind FROM zones WHERE id=$1', [input.repairZone])).rows[0]
    if (repair?.kind !== 'repair') throw new HttpError(400, 'Брак можно отправлять только на позицию ремонта.')
  }
  try {
    if (input.id) {
      const result = await db.query<Zone>(`UPDATE zones SET code=$2, name=$3, kind=$4, repair_zone=$5, position=$6, archived=$7
        WHERE id=$1 RETURNING ${columns}`, [input.id, input.code, input.name, input.kind, input.repairZone, input.position, input.archived])
      if (!result.rowCount) throw new HttpError(404, 'Позиция не найдена.')
      return result.rows[0]
    }
    return (await db.query<Zone>(`INSERT INTO zones (id, code, name, kind, repair_zone, position, archived)
      VALUES ('z' || substr(md5(random()::text), 1, 10), $1, $2, $3, $4, $5, $6) RETURNING ${columns}`,
      [input.code, input.name, input.kind, input.repairZone, input.position, input.archived])).rows[0]
  } catch (error) {
    if ((error as { code?: string }).code === '23505') throw new HttpError(409, 'Такой код уже есть у другой позиции.')
    throw error
  }
}

async function activeZone(db: PoolClient, zoneId: string) {
  const zone = (await db.query('SELECT archived FROM zones WHERE id=$1', [zoneId])).rows[0]
  if (!zone || zone.archived) throw new HttpError(400, 'Такой позиции нет.')
}

/** Позиция при начале смены. Вызывается в той же транзакции, что и запись начала. */
export async function placeShift(db: PoolClient, shiftId: string, zoneId: string, at: Date) {
  await activeZone(db, zoneId)
  await db.query('UPDATE shifts SET zone_id=$2 WHERE id=$1', [shiftId, zoneId])
  await db.query('INSERT INTO shift_zones (shift_id, zone_id, started_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [shiftId, zoneId, at])
}

/** Переход на другую позицию в открытой смене. */
export async function moveShift(db: PoolClient, actor: string, zoneId: string) {
  await db.query('SELECT pg_advisory_xact_lock(741060114, hashtext($1))', [actor])
  const open = (await db.query('SELECT id, zone_id FROM shifts WHERE actor=$1 AND ended_at IS NULL', [actor])).rows[0]
  if (!open) throw new HttpError(409, 'Сначала начните смену.')
  if (open.zone_id === zoneId) return
  await placeShift(db, open.id, zoneId, new Date())
}
