import type { PoolClient } from 'pg'
import { HttpError, nextPalletNumberSql } from './db'
import type { Member, Pallet, PalletMember, PalletSet } from './types'

async function nextPalletNumber(db: DB) {
  return (await db.query<{ number: string }>(`SELECT ${nextPalletNumberSql} AS number`)).rows[0].number
}

type DB = Pick<PoolClient, 'query'>

const statusJoins = `
  LEFT JOIN events d ON d.item_id=e.id AND d.kind='defect'
  LEFT JOIN LATERAL (
    SELECT status FROM defect_workflow WHERE defect_number=d.defect_number AND unit=0 ORDER BY version DESC LIMIT 1
  ) w ON true
  CROSS JOIN LATERAL (
    SELECT COALESCE(sum(good_delta+defects_delta),0) AS total,COALESCE(sum(defects_delta),0) AS defects
    FROM count_correction_entries WHERE source_id=e.id
  ) fix
`
const good = "(fix.defects + (d.id IS NOT NULL)::int <= 0 OR w.status='good')"

const candidates = `
  FROM events e JOIN batches b ON b.id=e.batch_id
  JOIN members m ON m.id=e.actor
  ${statusJoins}
  WHERE b.counter_id=$1 AND b.mode='set' AND b.deleted_at IS NULL AND e.kind='unit'
    AND ($2::boolean OR e.actor=$3) AND fix.total>=0 AND ${good}
    AND NOT EXISTS (SELECT FROM pallet_items pi WHERE pi.item_id=e.id AND pi.released_at IS NULL)
`

export async function palletCandidates(db: DB, viewer: Member, counter: string, before?: string) {
  const { rows } = await db.query<PalletSet>(`
    SELECT e.id, e.seq::text AS "recordNumber", e.serial, m.name AS operator, e.tapped_at AS at
    ${candidates} AND ($4::bigint IS NULL OR e.seq<$4)
    ORDER BY e.seq DESC LIMIT 31
  `, [counter, viewer.role==='admin', viewer.id, before ?? null])
  return { entries: rows.slice(0,30), next: rows.length>30 ? rows[29].recordNumber : null, nextNumber: await nextPalletNumber(db) }
}

const header = `SELECT p.id,p.number::text,c.name AS counter,m.name AS creator,p.created_at AS at,
  (SELECT count(*)::int FROM pallet_items pi WHERE pi.pallet_id=p.id) AS quantity,
  ($2::boolean OR ($3::boolean AND p.created_by=$4)) AS "canRelease"
  FROM pallets p JOIN counters c ON c.id=p.counter_id JOIN members m ON m.id=p.created_by`

export async function listPallets(db: DB, viewer: Member, counter?: string, before?: string) {
  const { rows } = await db.query<Pallet>(`
    ${header}
    WHERE ($1::uuid IS NULL OR p.counter_id=$1) AND p.released_at IS NULL
      AND ($5::bigint IS NULL OR p.number<$5)
    ORDER BY p.number DESC LIMIT 21
  `, [counter ?? null, viewer.role==='admin', viewer.role==='operator', viewer.id, before ?? null])
  return { entries: rows.slice(0,20), next: rows.length>20 ? rows[19].number : null }
}

export async function palletContents(db: DB, viewer: Member, pallet: string) {
  const { rows: [info] } = await db.query<Pallet>(`${header} WHERE p.id=$1 AND p.released_at IS NULL`,
    [pallet, viewer.role==='admin', viewer.role==='operator', viewer.id])
  if (!info) throw new HttpError(404, 'Палет не найден или уже расформирован.')
  const { rows: entries } = await db.query<PalletMember>(`
    SELECT pi.item_id AS id,pi.record_number::text AS "recordNumber",
      CASE WHEN e.id IS NULL THEN pi.serial_at_pack ELSE e.serial END AS serial,
      CASE WHEN e.id IS NULL OR b.deleted_at IS NOT NULL OR fix.total<0 THEN 'removed'
        WHEN ${good} THEN 'good' ELSE 'defect' END AS status
    FROM pallet_items pi LEFT JOIN events e ON e.id=pi.item_id LEFT JOIN batches b ON b.id=e.batch_id
    ${statusJoins}
    WHERE pi.pallet_id=$1 AND pi.released_at IS NULL ORDER BY pi.record_number
  `, [pallet])
  return { info, entries }
}

export async function createPallet(db: PoolClient, editor: Member, counter: string, ids: string[], expectedNumber?: string) {
  // Serialize with taps, undo, corrections and competing pallet requests on the counter.
  const locked = await db.query('SELECT id FROM counters WHERE id=$1 FOR UPDATE', [counter])
  if (!locked.rowCount) throw new HttpError(404, 'Счётчик не найден.')
  const chosen = await db.query<{ id: string; seq: string; serial: string | null }>(`
    SELECT e.id,e.seq,e.serial ${candidates} AND e.id=ANY($4::uuid[])
  `, [counter, editor.role==='admin', editor.id, ids])
  if (chosen.rows.length !== ids.length) {
    throw new HttpError(409, 'Один из комплектов уже в палете, снят с учёта или недоступен. Обновите список.')
  }
  // Pallet numbers are shared across counters. Never save under a different number
  // than the operator just saw, even when two counters pack at the same time.
  await db.query('SELECT pg_advisory_xact_lock(741060120)')
  if (expectedNumber !== undefined && expectedNumber !== await nextPalletNumber(db)) {
    throw new HttpError(409, 'Номер палета изменился. Проверьте новый номер перед сборкой.')
  }
  const { rows: [pallet] } = await db.query<{ id: string; number: string }>(
    'INSERT INTO pallets(counter_id,created_by) VALUES($1,$2) RETURNING id,number::text', [counter,editor.id])
  await db.query(`INSERT INTO pallet_items(pallet_id,item_id,record_number,serial_at_pack)
    SELECT $1,id,seq,serial FROM events WHERE id=ANY($2::uuid[])`, [pallet.id, ids])
  return pallet
}

export async function releasePallet(db: PoolClient, editor: Member, pallet: string) {
  const { rows: [info] } = await db.query<{ counter_id: string; created_by: string }>(
    'SELECT counter_id,created_by FROM pallets WHERE id=$1 AND released_at IS NULL', [pallet])
  if (!info) throw new HttpError(404, 'Палет не найден или уже расформирован.')
  if (editor.role!=='admin' && editor.id!==info.created_by) throw new HttpError(403, 'Расформировать палет может его автор или администратор.')
  await db.query('SELECT id FROM counters WHERE id=$1 FOR UPDATE', [info.counter_id])
  const result = await db.query(
    'UPDATE pallets SET released_at=transaction_timestamp(),released_by=$2 WHERE id=$1 AND released_at IS NULL', [pallet, editor.id])
  if (!result.rowCount) throw new HttpError(409, 'Палет уже расформирован.')
  await db.query('UPDATE pallet_items SET released_at=transaction_timestamp() WHERE pallet_id=$1', [pallet])
  return { ok: true }
}
