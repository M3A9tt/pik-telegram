import type { PoolClient } from 'pg'
import { ensureSerialAvailable, HttpError } from './db'
import type { Member } from './types'
import { manager } from './types'

export async function editItemSerial(db: PoolClient, editor: Member, itemId: string, expected: string | null, serial: string) {
  const { rows: [item] } = await db.query<{ counter_id: string; actor: string }>(`
    SELECT b.counter_id,e.actor FROM events e JOIN batches b ON b.id=e.batch_id
    WHERE e.id=$1 AND e.kind='unit'
  `, [itemId])
  if (!item) throw new HttpError(404, 'Изделие не найдено.')
  if (!manager(editor.role) && (editor.role !== 'operator' || editor.id !== item.actor)) {
    throw new HttpError(403, 'Серийный номер может исправить автор записи или администратор.')
  }
  await db.query('SELECT id FROM counters WHERE id=$1 FOR UPDATE', [item.counter_id])
  const { rows: [current] } = await db.query<{ serial: string | null; removed: boolean }>(`
    SELECT e.serial, b.deleted_at IS NOT NULL OR COALESCE((
      SELECT SUM(r.good_delta+r.defects_delta) FROM count_correction_entries r WHERE r.source_id=e.id
    ),0)<0 AS removed
    FROM events e JOIN batches b ON b.id=e.batch_id WHERE e.id=$1
  `, [itemId])
  if (current.removed) throw new HttpError(409, 'Изделие снято с учёта.')
  if (current.serial === serial) return { serial }
  if (current.serial !== expected) throw new HttpError(409, 'Номер уже изменили. Откройте запись снова.')
  await ensureSerialAvailable(db, item.counter_id, serial, itemId)
  await db.query('UPDATE events SET serial=$2 WHERE id=$1 OR item_id=$1', [itemId, serial])
  await db.query('INSERT INTO item_serial_edits(item_id,actor,previous_serial,serial) VALUES ($1,$2,$3,$4)',
    [itemId, editor.id, current.serial, serial])
  return { serial }
}

