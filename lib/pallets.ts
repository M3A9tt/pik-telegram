import { createHash } from 'node:crypto'
import type { PoolClient } from 'pg'
import { once } from './bulk'
import { HttpError, nextPalletNumberSql } from './db'
import { good, packingRouteJoins, palletCandidateSql, statusJoins, unpackedPalletItemsSql, unpackedSql } from './pallet-queries'
import type { Member, Pallet, PalletMember, PalletPackingMode, PalletPreview, PalletQueue, PalletQueueModel, PalletSet } from './types'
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

const boxItems = `
  SELECT bx.id AS box_id,e.id
  FROM ready_boxes bx JOIN box_items bi ON bi.box_id=bx.id AND bi.released_at IS NULL
  JOIN events e ON e.id=bi.item_id AND e.kind='unit'
  JOIN batches b ON b.id=e.batch_id AND b.counter_id=bx.counter_id AND b.deleted_at IS NULL
  ${statusJoins}
  WHERE fix.total>=0 AND ${good} AND ${unpackedSql}
`

export async function palletQueue(db: DB, viewer: Member): Promise<PalletQueue> {
  const { rows } = await db.query<PalletQueueModel & { zone: string | null; zoneName: string }>(`
    WITH packing_routes AS (
      SELECT c.id, dest.id AS zone, dest.name, dest.position, src.boxes
      FROM counters c ${packingRouteJoins}
    ), unpacked AS MATERIALIZED (
      ${unpackedPalletItemsSql('SELECT id FROM packing_routes', true)}
    ), loose AS (
      SELECT e.counter_id,count(*)::int AS waiting FROM unpacked e ${statusJoins}
      WHERE fix.total>=0 AND ${good} GROUP BY e.counter_id
    ), ready_boxes AS (
      SELECT bx.id,bx.counter_id,bx.number,bx.created_by
      FROM boxes bx LEFT JOIN packing_routes r ON r.id=bx.counter_id
      WHERE bx.released_at IS NULL AND bx.pallet_id IS NULL AND (r.id IS NOT NULL OR $2::boolean OR bx.created_by=$1)
    ), box_quantities AS (
      SELECT box_id,count(*)::int AS quantity FROM (${boxItems}) items GROUP BY box_id
    ), boxed AS (
      SELECT bx.counter_id,count(q.box_id)::int AS boxes,coalesce(sum(q.quantity),0)::int AS quantity,
        coalesce(jsonb_agg(jsonb_build_object('id',bx.id,'number',bx.number::text) ORDER BY bx.number)
          FILTER (WHERE ($2::boolean OR bx.created_by=$1) AND (NOT coalesce(r.boxes,false) OR q.box_id IS NULL)), '[]') AS releasable
      FROM ready_boxes bx LEFT JOIN box_quantities q ON q.box_id=bx.id
      LEFT JOIN packing_routes r ON r.id=bx.counter_id GROUP BY bx.counter_id
    )
    SELECT r.zone,coalesce(r.name,'Готовые коробки') AS "zoneName",c.id,c.name,
      coalesce(r.boxes,false) AS "useBoxes",coalesce(w.waiting,0) AS waiting,
      coalesce(x.boxes,0) AS boxes,coalesce(x.quantity,0) AS boxed,coalesce(x.releasable,'[]') AS "releasableBoxes"
    FROM counters c LEFT JOIN packing_routes r ON r.id=c.id
    LEFT JOIN loose w ON w.counter_id=c.id LEFT JOIN boxed x ON x.counter_id=c.id
    WHERE r.id IS NOT NULL OR x.counter_id IS NOT NULL
    ORDER BY r.position NULLS LAST,r.zone,coalesce(w.waiting,0)+coalesce(x.quantity,0) DESC,c.name,c.id
  `, [viewer.id, manager(viewer.role)])
  const zones: PalletQueue['zones'] = []
  for (const { zone, zoneName, ...model } of rows) {
    if (zones.at(-1)?.id !== zone) zones.push({ id: zone, name: zoneName, models: [] })
    zones.at(-1)!.models.push(model)
  }
  return { zones }
}

async function packingRoute(db: DB, counter: string, lock = false) {
  const { rows: [route] } = await db.query<{ source: string; destination: string; boxes: boolean }>(`
    WITH source AS MATERIALIZED (
      SELECT src.id,src.pallet_zone,src.boxes,src.archived
      FROM counters c JOIN zones src ON src.id=c.zone_id WHERE c.id=$1 ${lock ? 'FOR SHARE OF src' : ''}
    ), destination AS MATERIALIZED (
      SELECT dest.id,dest.archived FROM source s JOIN zones dest ON dest.id=s.pallet_zone ${lock ? 'FOR SHARE OF dest' : ''}
    )
    SELECT s.id AS source,d.id AS destination,s.boxes
    FROM source s JOIN destination d ON d.id=s.pallet_zone WHERE NOT s.archived AND NOT d.archived
  `, [counter])
  return route
}

/** «Коробка готова»: годные россыпью ложатся в новую коробку. */
export async function createBox(db: PoolClient, editor: Member, counter: string) {
  const locked = await db.query('SELECT id FROM counters WHERE id=$1 FOR UPDATE', [counter])
  if (!locked.rowCount) throw new HttpError(404, 'Счётчик не найден.')
  if (!(await packingRoute(db, counter, true))?.boxes) throw new HttpError(409, 'Упаковка в коробки выключена.')
  const { rows } = await db.query<{ id: string }>(`SELECT e.id ${candidates} ORDER BY e.seq LIMIT 500`, [counter, manager(editor.role), editor.id])
  if (!rows.length) throw new HttpError(409, 'Класть в коробку нечего: новых годных нет.')
  const { rows: [box] } = await db.query<{ id: string; number: string }>(
    'INSERT INTO boxes(counter_id,created_by) VALUES($1,$2) RETURNING id,number::text', [counter, editor.id])
  await db.query('INSERT INTO box_items(box_id,item_id) SELECT $1,unnest($2::uuid[])', [box.id, rows.map(row => row.id)])
  return { ...box, quantity: rows.length }
}

export async function releaseBox(db: PoolClient, editor: Member, box: string) {
  const { rows: [info] } = await db.query<{ counter_id: string; created_by: string }>(
    'SELECT counter_id,created_by FROM boxes WHERE id=$1', [box])
  if (!info) throw new HttpError(404, 'Коробка не найдена.')
  if (!manager(editor.role) && editor.id!==info.created_by) throw new HttpError(403, 'Отменить коробку может её автор, мастер или администратор.')
  await db.query('SELECT id FROM counters WHERE id=$1 FOR UPDATE', [info.counter_id])
  const released = await db.query(`
    UPDATE boxes SET released_at=transaction_timestamp() WHERE id=$1 AND released_at IS NULL AND pallet_id IS NULL
  `, [box])
  if (!released.rowCount) throw new HttpError(409, 'Коробку уже отменили или поставили на палет.')
  await db.query('UPDATE box_items SET released_at=transaction_timestamp() WHERE box_id=$1 AND released_at IS NULL', [box])
  return { ok: true }
}

async function quickComposition(db: DB, editor: Member, counter: string, mode: PalletPackingMode, lock = false) {
  const route = await packingRoute(db, counter, lock)
  if (mode === 'loose' && (!route || route.boxes)) throw new HttpError(409, 'Путь до палета изменился. Откройте сборку снова.')
  const { rows } = mode === 'boxed'
    ? await db.query<{ id: string; box_id: string | null }>(`
        WITH ready_boxes AS (
          SELECT id,counter_id FROM boxes WHERE counter_id=$1 AND released_at IS NULL AND pallet_id IS NULL
            AND ($2::boolean OR created_by=$3)
        )
        ${boxItems} ORDER BY bx.id,e.id
      `, [counter, Boolean(route) || manager(editor.role), editor.id])
    : await db.query<{ id: string; box_id: string | null }>(`
        WITH unpacked AS MATERIALIZED (${unpackedPalletItemsSql('SELECT $1::uuid AS id', true)})
        SELECT e.id,NULL AS box_id FROM unpacked e ${statusJoins}
        WHERE fix.total>=0 AND ${good} ORDER BY e.seq
      `, [counter])
  const items = mode === 'loose' ? rows.slice(0,500) : rows
  const boxes = [...new Set(items.flatMap(item => item.box_id ? [item.box_id] : []))]
  const revision = createHash('sha256').update(JSON.stringify([counter, mode, route, rows])).digest('hex')
  return { items: items.map(item => item.id), boxes, preview: { revision, quantity: items.length, boxes: boxes.length } }
}

export async function previewQuickPallet(db: DB, editor: Member, counter: string, mode: PalletPackingMode): Promise<PalletPreview> {
  return (await quickComposition(db, editor, counter, mode)).preview
}

export async function confirmQuickPallet(db: PoolClient, editor: Member, input: {
  counter: string; mode: PalletPackingMode; revision: string; requestId: string
}) {
  return once(db, editor.id, input.requestId, 'pallets', input, async () => {
    const locked = await db.query('SELECT id FROM counters WHERE id=$1 FOR UPDATE', [input.counter])
    if (!locked.rowCount) throw new HttpError(404, 'Счётчик не найден.')
    const { items, boxes, preview } = await quickComposition(db, editor, input.counter, input.mode, true)
    if (preview.revision !== input.revision || !items.length) {
      throw new HttpError(409, 'Состав палета изменился. Проверьте количество ещё раз.')
    }
    const pallet = await insertPallet(db, editor, input.counter, items)
    if (boxes.length) {
      await db.query('UPDATE boxes SET pallet_id=$1 WHERE id=ANY($2::uuid[])', [pallet.id, boxes])
      // Брак не едет на палет. После ремонта изделие сможет снова попасть в очередь.
      await db.query(`
        UPDATE box_items SET released_at=transaction_timestamp()
        WHERE box_id=ANY($1::uuid[]) AND released_at IS NULL AND NOT (item_id=ANY($2::uuid[]))
      `, [boxes, items])
    }
    return { ...pallet, boxes: boxes.length, quantity: items.length }
  })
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
