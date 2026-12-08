import type { PoolClient } from 'pg'
import { HttpError, nextPalletNumberSql } from './db'
import { freeGoodSql, good, palletCandidateSql, statusJoins, palletSourceSql, looseSql } from './pallet-queries'
import type { Member, Pallet, PalletMember, PalletSet } from './types'
import { manager } from './types'

async function nextPalletNumber(db: DB) {
  return (await db.query<{ number: string }>(`SELECT ${nextPalletNumberSql} AS number`)).rows[0].number
}

type DB = Pick<PoolClient, 'query'>

const candidates = palletCandidateSql('$1', '$2', '$3')

export async function palletCandidates(db: DB, viewer: Member, counter: string, before?: string) {
  const { rows } = await db.query<PalletSet>(`
    SELECT e.id, e.seq::text AS "recordNumber", e.serial, m.name AS operator, e.tapped_at AS at, b.number AS batch, b.mode
    ${candidates} AND ($4::bigint IS NULL OR e.seq<$4)
    ORDER BY e.seq DESC LIMIT 31
  `, [counter, manager(viewer.role), viewer.id, before ?? null])
  const { rows: [{ total }] } = await db.query<{ total: number }>(`SELECT count(*)::int AS total ${candidates}`, [counter, manager(viewer.role), viewer.id])
  return { entries: rows.slice(0,30), next: rows.length>30 ? rows[29].recordNumber : null, nextNumber: await nextPalletNumber(db), total }
}

type QueueModel = { id: string; name: string; waiting: number; boxes: number; boxed: number; boxIds: string[] }
/**
 * Очередь палета по позициям, где его собирают: какие модели (счётчики), сколько годных ждёт россыпью
 * и сколько готовых коробок. Путь и «через коробки» задаёт администратор у позиций.
 */
export async function palletQueue(db: DB) {
  const { rows } = await db.query<QueueModel & { zone: string; zoneName: string; useBoxes: boolean }>(`
    SELECT dest.id AS zone, dest.name AS "zoneName", c.id, c.name, src.boxes AS "useBoxes",
      coalesce(w.waiting,0)::int AS waiting, coalesce(x.boxes,0)::int AS boxes, coalesce(x.boxed,0)::int AS boxed,
      coalesce(x.ids,'{}') AS "boxIds"
    FROM counters c JOIN zones src ON src.id=c.zone_id AND NOT src.archived JOIN zones dest ON dest.id=src.pallet_zone
    LEFT JOIN (SELECT b.counter_id, count(*) AS waiting ${freeGoodSql} ${looseSql} AND b.counter_id IN (${palletSourceSql})
      GROUP BY b.counter_id) w ON w.counter_id=c.id
    -- В коробках считаем только годные: столько же и уйдёт на палет, а оператор сверяет это число.
    -- Коробка, где годных не осталось (весь брак), в очередь не попадает: ставить на палет нечего.
    LEFT JOIN (SELECT bx.counter_id, count(DISTINCT bx.id) FILTER (WHERE bi.item_id IS NOT NULL) AS boxes, count(bi.item_id) AS boxed,
      array_agg(DISTINCT bx.id) FILTER (WHERE bi.item_id IS NOT NULL) AS ids
      FROM boxes bx LEFT JOIN box_items bi ON bi.box_id=bx.id AND bi.released_at IS NULL
        AND EXISTS (SELECT 1 ${freeGoodSql} AND e.id=bi.item_id)
      WHERE bx.released_at IS NULL AND bx.pallet_id IS NULL GROUP BY bx.counter_id) x ON x.counter_id=c.id
    ORDER BY dest.position, dest.id, coalesce(w.waiting,0)+coalesce(x.boxed,0) DESC, c.name, c.id
  `)
  const zones: { id: string; name: string; models: (QueueModel & { useBoxes: boolean })[] }[] = []
  for (const { zone, zoneName, ...model } of rows) {
    if (zones.at(-1)?.id !== zone) zones.push({ id: zone, name: zoneName, models: [] })
    zones.at(-1)!.models.push(model)
  }
  return { zones }
}

/** «Коробка готова»: всё, что ждёт россыпью на этой модели, ложится в новую коробку. Считать не нужно. */
export async function createBox(db: PoolClient, editor: Member, counter: string) {
  const locked = await db.query('SELECT id FROM counters WHERE id=$1 FOR UPDATE', [counter])
  if (!locked.rowCount) throw new HttpError(404, 'Счётчик не найден.')
  const { rows } = await db.query<{ id: string }>(`SELECT e.id ${candidates} ORDER BY e.seq LIMIT 500`, [counter, manager(editor.role), editor.id])
  if (!rows.length) throw new HttpError(409, 'Класть в коробку нечего: новых годных нет.')
  const { rows: [box] } = await db.query<{ id: string; number: string }>(
    'INSERT INTO boxes(counter_id,created_by) VALUES($1,$2) RETURNING id,number::text', [counter, editor.id])
  await db.query('INSERT INTO box_items(box_id,item_id) SELECT $1,unnest($2::uuid[])', [box.id, rows.map(row => row.id)])
  return { ...box, quantity: rows.length }
}

/** Отменить коробку (нажали по ошибке): изделия снова ждут россыпью. Только пока коробка не на палете. */
export async function releaseBox(db: PoolClient, editor: Member, box: string) {
  const { rows: [info] } = await db.query<{ counter_id: string; created_by: string }>(
    'SELECT counter_id,created_by FROM boxes WHERE id=$1 AND released_at IS NULL AND pallet_id IS NULL', [box])
  if (!info) throw new HttpError(404, 'Коробка не найдена или уже на палете.')
  if (!manager(editor.role) && editor.id!==info.created_by) throw new HttpError(403, 'Отменить коробку может её автор или администратор.')
  await db.query('SELECT id FROM counters WHERE id=$1 FOR UPDATE', [info.counter_id])
  // Пока ждали блокировку, коробку могли уже поставить на палет или отменить: проверяем ещё раз в самом UPDATE.
  const result = await db.query('UPDATE boxes SET released_at=transaction_timestamp() WHERE id=$1 AND released_at IS NULL AND pallet_id IS NULL', [box])
  if (!result.rowCount) throw new HttpError(409, 'Коробка уже на палете или отменена.')
  await db.query('UPDATE box_items SET released_at=transaction_timestamp() WHERE box_id=$1 AND released_at IS NULL', [box])
  return { ok: true }
}

/**
 * «Палет готов» при работе коробками: ровно те коробки, которые оператор видел в окне подтверждения.
 * Коробку, закрытую после этого, не берём; если подтверждённая коробка отменена или количество
 * годных в них изменилось — отказ, оператор проверяет заново.
 */
export async function palletFromBoxes(db: PoolClient, editor: Member, counter: string, boxes: string[], quantity: number) {
  const locked = await db.query('SELECT id FROM counters WHERE id=$1 FOR UPDATE', [counter])
  if (!locked.rowCount) throw new HttpError(404, 'Счётчик не найден.')
  const { rows: ready } = await db.query<{ id: string }>(
    'SELECT id FROM boxes WHERE counter_id=$1 AND released_at IS NULL AND pallet_id IS NULL AND id=ANY($2::uuid[])', [counter, boxes])
  if (ready.length !== new Set(boxes).size) throw new HttpError(409, 'Коробки на палете изменились. Проверьте ещё раз.')
  const { rows: items } = await db.query<{ id: string }>(`
    SELECT e.id ${freeGoodSql} AND b.counter_id=$1
      AND ($2::boolean OR e.actor=$3 OR b.counter_id IN (${palletSourceSql}))
      AND EXISTS (SELECT FROM box_items bi WHERE bi.item_id=e.id AND bi.released_at IS NULL AND bi.box_id=ANY($4::uuid[]))
  `, [counter, manager(editor.role), editor.id, ready.map(box => box.id)])
  if (!items.length) throw new HttpError(409, 'В готовых коробках нет годных изделий.')
  if (items.length !== quantity) throw new HttpError(409, 'Количество на палете изменилось. Проверьте ещё раз.')
  const pallet = await insertPallet(db, editor, counter, items.map(item => item.id))
  await db.query('UPDATE boxes SET pallet_id=$1 WHERE id=ANY($2::uuid[])', [pallet.id, ready.map(box => box.id)])
  return { ...pallet, boxes: ready.length, quantity: items.length }
}

/** Все свободные годные записи счётчика (или одной партии) одним действием — до 500, старые первыми. */
export async function palletCandidateIds(db: DB, viewer: Member, counter: string, batch?: number) {
  const { rows } = await db.query<{ id: string }>(`
    SELECT e.id ${candidates} AND ($4::int IS NULL OR b.number=$4) ORDER BY e.seq LIMIT 500
  `, [counter, manager(viewer.role), viewer.id, batch ?? null])
  return { ids: rows.map(row => row.id) }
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
  `, [counter ?? null, manager(viewer.role), viewer.role==='operator', viewer.id, before ?? null])
  return { entries: rows.slice(0,20), next: rows.length>20 ? rows[19].number : null }
}

export async function palletContents(db: DB, viewer: Member, pallet: string) {
  const { rows: [info] } = await db.query<Pallet>(`${header} WHERE p.id=$1 AND p.released_at IS NULL`,
    [pallet, manager(viewer.role), viewer.role==='operator', viewer.id])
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
  `, [counter, manager(editor.role), editor.id, ids])
  if (chosen.rows.length !== ids.length) {
    throw new HttpError(409, 'Один из комплектов уже в палете, снят с учёта или недоступен. Обновите список.')
  }
  return insertPallet(db, editor, counter, ids, expectedNumber)
}

async function insertPallet(db: PoolClient, editor: Member, counter: string, ids: string[], expectedNumber?: string) {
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
  if (!manager(editor.role) && editor.id!==info.created_by) throw new HttpError(403, 'Расформировать палет может его автор или администратор.')
  await db.query('SELECT id FROM counters WHERE id=$1 FOR UPDATE', [info.counter_id])
  const result = await db.query(
    'UPDATE pallets SET released_at=transaction_timestamp(),released_by=$2 WHERE id=$1 AND released_at IS NULL', [pallet, editor.id])
  if (!result.rowCount) throw new HttpError(409, 'Палет уже расформирован.')
  await db.query('UPDATE pallet_items SET released_at=transaction_timestamp() WHERE pallet_id=$1', [pallet])
  // Коробки с расформированного палета снова готовы к палету.
  await db.query('UPDATE boxes SET pallet_id=NULL WHERE pallet_id=$1', [pallet])
  return { ok: true }
}
