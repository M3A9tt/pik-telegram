import type { PoolClient } from 'pg'
import type { Member, SerialRegisterEntry } from './types'
import { manager } from './types'
import { randomUUID } from 'node:crypto'
import { defectCode, HttpError } from './db'
import { editItemSerial } from './item-serials'
import { editDefect, findReport } from './defects'
import { correctionRows, insertCorrectionRows } from './correction-rows'

type DB = Pick<PoolClient, 'query'>
type Position = { item: string } | { number: string; unit: number }

const entries = (item: string, defect: string, unit: string) => `
      SELECT 'tap:' || u.id AS id,u.serial,u.recorded_at AS source_at,u.tapped_at AS at,b.counter_id,b.number AS batch,
        b.closed_at IS NULL AS "batchOpen",b.mode,u.actor,b.id AS batch_id,u.id AS source_id,d.defect_number,0 AS unit,u.seq::text AS "recordNumber",
        COALESCE((SELECT source_at FROM count_correction_entries
          WHERE correction_id=w.id AND source_id=u.id AND good_delta>0),u.recorded_at) AS ledger_at,
        CASE WHEN fix.defects + (d.id IS NOT NULL)::int > 0 THEN COALESCE(w.status, 'defect') ELSE 'good' END AS status
      FROM events u
      JOIN batches b ON b.id=u.batch_id
      LEFT JOIN events d ON d.item_id=u.id AND d.kind='defect'
      CROSS JOIN LATERAL (
        SELECT COALESCE(sum(e.good_delta+e.defects_delta),0) AS total,COALESCE(sum(e.defects_delta),0) AS defects
        FROM count_correction_entries e WHERE e.source_id=u.id
      ) fix
      LEFT JOIN LATERAL (
        SELECT id,status FROM defect_workflow WHERE defect_number=d.defect_number AND unit=0 ORDER BY version DESC LIMIT 1
      ) w ON true
      WHERE (${item}::uuid IS NULL OR u.id=${item}) AND ${defect}::bigint IS NULL AND u.kind='unit' AND b.deleted_at IS NULL AND fix.total>=0
        AND ($1::uuid IS NULL OR b.counter_id=$1)
      UNION ALL
      SELECT 'defect:' || p.defect_number || ':' || p.unit,p.serial,e.source_at,c.recorded_at,b.counter_id,b.number,
        b.closed_at IS NULL,b.mode,e.actor,b.id,
        CASE WHEN w.status='good' THEN w.id ELSE c.id END,p.defect_number,p.unit,NULL::text,
        COALESCE((SELECT source_at FROM count_correction_entries
          WHERE correction_id=w.id AND source_id=w.id AND good_delta>0),e.source_at),
        COALESCE(w.status, 'defect')
      FROM defect_position_serials p
      JOIN count_corrections c ON c.defect_number=p.defect_number
      JOIN count_correction_entries e ON e.correction_id=c.id AND e.source_id=c.id AND e.defects_delta>0
      JOIN batches b ON b.id=c.batch_id
      LEFT JOIN LATERAL (
        SELECT id,status FROM defect_workflow WHERE defect_number=p.defect_number AND unit=p.unit ORDER BY version DESC LIMIT 1
      ) w ON true
      WHERE ${item}::uuid IS NULL AND (${defect}::bigint IS NULL OR (p.defect_number=${defect} AND p.unit=${unit}))
        AND b.deleted_at IS NULL AND ($1::uuid IS NULL OR b.counter_id=$1)
        AND NOT EXISTS (SELECT 1 FROM defect_accounting_exclusions x
          WHERE x.defect_number=p.defect_number AND x.units @> p.unit::bigint AND NOT x.repaired)
        AND NOT EXISTS (SELECT 1 FROM count_correction_entries x
          WHERE w.status='good' AND x.source_id=w.id AND x.good_delta<0)
`

export async function serialRegister(db: DB, viewer: Member, filters: {
  counter?: string; shift?: string; serial?: string; offset: number
}) {
  const { rows } = await db.query<SerialRegisterEntry>(`
    WITH shift_window AS (
      SELECT started_at, COALESCE(ended_at, statement_timestamp()) AS end_at
      FROM shifts WHERE id=$2 AND actor=$3
    ), entries AS (${entries('$6', '$7', '$8')})
    SELECT e.id,e.serial,e."recordNumber",e.at,e.batch,e."batchOpen",e.mode,e.status,
      c.name AS counter,m.name AS operator,($9::boolean OR ($10::boolean AND e.actor=$3)) AS "canManage",
      (SELECT coalesce(jsonb_agg(jsonb_build_object('text',n.text,'author',nm.name,'at',n.created_at) ORDER BY n.created_at),'[]'::jsonb)
        FROM item_notes n JOIN members nm ON nm.id=n.actor WHERE e.id LIKE 'tap:%' AND n.item_id::text=substr(e.id,5)) AS notes
    FROM entries e JOIN counters c ON e.counter_id=c.id JOIN members m ON m.id=e.actor
    WHERE ($2::uuid IS NULL OR EXISTS (SELECT 1 FROM shift_window s
      WHERE e.source_at>=s.started_at AND e.source_at<s.end_at))
      AND ($4::text IS NULL OR upper(e.serial)=upper($4)
        OR ($4 ~ '^[0-9]{4}([0-9]{3})?$' AND right(e.serial,length($4))=$4))
    ORDER BY e.source_at DESC,e.id DESC LIMIT 31 OFFSET $5
  `, [filters.counter ?? null, filters.shift ?? null, viewer.id, filters.serial ?? null, filters.offset, null, null, null, manager(viewer.role), viewer.role==='operator'])
  return { entries: rows.slice(0,30), more: rows.length>30 }
}

type Entry = Pick<SerialRegisterEntry, 'serial' | 'status' | 'mode' | 'recordNumber'> & {
  actor: string; ledger_at: string; batch_id: string; counter_id: string; source_id: string
  defect_number: string | null; unit: number
}

async function currentEntry(db: DB, position: Position) {
  const { rows: [entry] } = await db.query<Entry>(`
    WITH entries AS (${entries('$2', '$3', '$4')})
    SELECT actor,ledger_at::text,batch_id,counter_id,source_id,defect_number,unit,serial,status,mode,"recordNumber" FROM entries
  `, [null, 'item' in position ? position.item : null, 'number' in position ? position.number : null,
    'unit' in position ? position.unit : null])
  if (!entry) throw new HttpError(404, 'Запись не найдена или уже снята с учёта.')
  return entry
}

function canManage(viewer: Member, entry: Entry) {
  if (!manager(viewer.role) && (viewer.role !== 'operator' || viewer.id !== entry.actor)) {
    throw new HttpError(403, 'Запись может изменить её автор или администратор.')
  }
}

export async function changeRegister(db: PoolClient, editor: Member, position: Position, input: {
  expected: string | null; serial: string
} | { expected: string | null; expectedMode?: SerialRegisterEntry['mode']; status: SerialRegisterEntry['status']; reason: string }) {
  const original = await currentEntry(db, position)
  canManage(editor, original)
  // Same lock order as counting and repair. Keep the original contribution date for every correction.
  if ('reason' in input) {
    await db.query('SELECT pg_advisory_xact_lock(741060114, hashtext($1))', [editor.id])
  }
  await db.query('SELECT id FROM counters WHERE id=$1 FOR UPDATE', [original.counter_id])
  if (original.defect_number) {
    await db.query('SELECT pg_advisory_xact_lock(741060117, hashtext($1))', [original.defect_number + ':' + original.unit])
  }
  const entry = await currentEntry(db, position)
  canManage(editor, entry)
  if (entry.serial !== input.expected || ('status' in input && (entry.status !== input.status || (input.expectedMode && entry.mode !== input.expectedMode)))) {
    throw new HttpError(409, 'Запись изменилась. Откройте её снова.')
  }

  if ('serial' in input) {
    if ('item' in position) return editItemSerial(db, editor, position.item, entry.serial, input.serial)
    const ticket = { number: position.number, unit: position.unit }
    const report = await findReport(db, editor, ticket)
    const code = await defectCode(db, ticket.number, ticket.unit)
    if (!code) throw new HttpError(404, 'Запись о браке не найдена.')
    await editDefect(db, editor, code, {
      subject: report.subject, detail: report.detail, revision: report.revision, expectedSerial: entry.serial, serial: input.serial,
    })
    return { serial: input.serial }
  }

  const { rows: [shift] } = await db.query<{ id: string }>(
    'SELECT id FROM shifts WHERE actor=$1 AND ended_at IS NULL', [editor.id])
  if (!shift) throw new HttpError(409, 'Начните смену перед удалением записи.')
  const { rows: [batch] } = await db.query<{
    good: number; defects: number; label: string; target: number | null; mode: SerialRegisterEntry['mode']; counter: string
  }>(`SELECT b.good,b.defects,b.label,b.target,b.mode,c.name AS counter
    FROM batches b JOIN counters c ON c.id=b.counter_id WHERE b.id=$1 AND b.deleted_at IS NULL`, [entry.batch_id])
  const isGood = entry.status === 'good'
  if (!batch || (isGood ? batch.good : batch.defects) < 1) {
    throw new HttpError(409, 'Изменился итог подсчёта. Обновите сводку.')
  }
  const { counter, ...before } = batch
  const after = { ...before, good: before.good - Number(isGood), defects: before.defects - Number(!isGood) }
  const correction = randomUUID()
  await insertCorrectionRows(db, correctionRows(correction, entry.batch_id, before, after, []), {
    actor: editor.id, shift: shift.id, counterName: counter, reason: 'Снят с учёта ' + (entry.serial ?? 'комплект (запись №' + entry.recordNumber + ')') + ': ' + input.reason, action: 'edit',
  })
  await db.query(`INSERT INTO count_correction_entries(correction_id,source_id,actor,source_at,good_delta,defects_delta)
    VALUES($1,$2,$3,$4,$5,$6)`, [correction, entry.source_id, entry.actor, entry.ledger_at, isGood ? -1 : 0, isGood ? 0 : -1])
  if (!isGood && entry.defect_number) {
    await db.query(`INSERT INTO defect_accounting_exclusions(defect_number,units) VALUES($1,int8range($2::bigint,$2::bigint+1))`,
      [entry.defect_number, entry.unit])
  }
  await db.query('UPDATE batches SET good=$2,defects=$3 WHERE id=$1', [entry.batch_id, after.good, after.defects])
  return { ok: true }
}
