import type { PoolClient } from 'pg'
import { defectCode, HttpError, member, saveMoreReasons } from './db'
import { editItemSerial } from './item-serials'
import { findDefect, findReport, resolveTicket } from './defects'
import { repairActions, type ItemHistory, type PieceDefect, type Member, type RepairStep, manager } from './types'

type DB = Pick<PoolClient, 'query'>
type Unit = {
  batch_id: string; counter_id: string; actor: string; serial: string | null
}

async function activeShift(db: DB, actor: string) {
  const result = await db.query<{ id: string }>('SELECT id FROM shifts WHERE actor=$1 AND ended_at IS NULL', [actor])
  if (!result.rows[0]) throw new HttpError(409, 'Сначала начните смену.')
  return result.rows[0].id
}

export async function searchItems(db: DB, viewer: Member, filters: { serial?: string; counter?: string; item?: string; offset: number }) {
  const { rows } = await db.query<ItemHistory>(`
    WITH matching AS (
      SELECT u.id,u.seq,u.serial,u.tapped_at,u.recorded_at,u.batch_id,u.actor
      FROM events u JOIN batches b ON b.id=u.batch_id
      WHERE u.kind='unit' AND (
        ($1::text IS NOT NULL AND u.serial IS NOT NULL AND
          (upper(u.serial)=upper($1) OR ($1 ~ '^[0-9]{4}([0-9]{3})?$' AND right(u.serial,length($1))=$1))) OR
        ($6::uuid IS NOT NULL AND b.counter_id=$6) OR ($7::uuid IS NOT NULL AND u.id=$7)
      )
      ORDER BY u.recorded_at DESC,u.seq DESC LIMIT 31 OFFSET $5
    )
    SELECT u.id,u.seq::text AS number,u.serial,u.tapped_at AS at,m.name AS operator,c.name AS counter,c.id AS "counterId",b.number AS batch,b.mode,
      c.zone_id AS "zoneId",
      (SELECT jsonb_build_object('status',w.status,'at',w.at,'by',wm.name) FROM defect_workflow w JOIN members wm ON wm.id=w.actor
        WHERE w.defect_number=v.defect_number ORDER BY w.version DESC LIMIT 1) AS repair,
      b.deleted_at IS NOT NULL OR COALESCE(fix.total,0)<0 AS removed,
      (v.id IS NULL AND b.deleted_at IS NULL AND b.good>0 AND NOT COALESCE(fix."removedGood",false) AND
        ($2::boolean OR $3::boolean)) AS "canReport",
      ARRAY(SELECT 'Б-' || l.name || '-' || COALESCE(
        (SELECT number FROM defect_list_positions WHERE defect_number=v.defect_number AND unit=0),
        (SELECT list_number FROM defect_ticket_edits WHERE defect_number=v.defect_number AND unit=0 ORDER BY revision DESC LIMIT 1),
        lower(r.span)) FROM defect_list_ranges r JOIN defect_lists l ON l.key=r.list_key
        WHERE r.defect_number=v.defect_number AND r.first_unit=0) AS defects,
      COALESCE(fix.history,'[]'::jsonb) AS corrections,
      (b.deleted_at IS NULL AND COALESCE(fix.total,0)>=0 AND ($2::boolean OR ($3::boolean AND u.actor=$4))) AS "canEditSerial",
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object('previous',h.previous_serial,'serial',h.serial,'editor',editor.name,'at',h.at)
          ORDER BY h.id DESC)
        FROM (SELECT * FROM item_serial_edits e WHERE e.item_id=u.id ORDER BY e.id DESC LIMIT 30) h
        JOIN members editor ON editor.id=h.actor
      ), '[]'::jsonb) AS "serialEdits"
    FROM matching u JOIN batches b ON b.id=u.batch_id JOIN counters c ON c.id=b.counter_id JOIN members m ON m.id=u.actor
    LEFT JOIN events v ON v.item_id=u.id AND v.kind='defect'
    LEFT JOIN LATERAL (
      SELECT sum(e.good_delta+e.defects_delta) AS total,bool_or(e.good_delta<0) AS "removedGood",jsonb_agg(jsonb_build_object(
        'at',a.recorded_at,'author',x.name,'reason',a.reason,'good',e.good_delta,'defects',e.defects_delta
      ) ORDER BY a.recorded_at DESC,a.id) AS history
      FROM count_correction_entries e JOIN count_corrections a ON a.id=e.correction_id JOIN members x ON x.id=a.editor
      WHERE e.source_id=u.id
    ) fix ON true
    ORDER BY u.recorded_at DESC,u.seq DESC
  `, [filters.serial ?? null,manager(viewer.role),viewer.role==='operator',viewer.id,filters.offset,filters.counter ?? null,filters.item ?? null])
  return { items: rows.slice(0,30), more: rows.length>30 }
}

export async function reportLateDefect(db: PoolClient, author: Member, itemId: string, request: PieceDefect & { id: string; serial?: string }) {
  const { rows: [item] } = await db.query<Unit>(`
    SELECT e.batch_id,b.counter_id,e.actor,e.serial FROM events e JOIN batches b ON b.id=e.batch_id
    WHERE e.id=$1 AND e.kind='unit'
  `, [itemId])
  if (!item) throw new HttpError(404, 'Изделие не найдено.')
  // Брак после теста часто находит не тот, кто проверял (упаковщик, ОТК): годное переводит в брак любой оператор.
  if (!manager(author.role) && author.role !== 'operator') throw new HttpError(403, 'Наблюдатель не может оформить брак.')
  await db.query('SELECT id FROM counters WHERE id=$1 FOR UPDATE', [item.counter_id])
  const { rows: [past] } = await db.query<{ defect_number: string }>(`
    SELECT defect_number FROM events WHERE id=$1 AND item_id=$2 AND actor=$3
      AND kind='defect' AND defect_subject=$4 AND defect_detail=$5
  `, [request.id,itemId,author.id,request.subject,request.detail])
  if (past) return { ok:true, defectCode: await defectCode(db, past.defect_number) }
  if ((await db.query('SELECT FROM events WHERE id=$1',[request.id])).rowCount) {
    throw new HttpError(409,'Идентификатор действия уже использован.')
  }
  const eligible = await db.query(`SELECT FROM batches WHERE id=$1 AND deleted_at IS NULL AND good>0
    AND NOT EXISTS (SELECT FROM events WHERE item_id=$2 AND kind='defect')
    AND NOT EXISTS (SELECT FROM count_correction_entries WHERE source_id=$2 AND good_delta<0)`, [item.batch_id,itemId])
  if (!eligible.rowCount) throw new HttpError(409, 'Изделие уже забраковано или снято с учёта.')
  if (request.serial) {
    const { rows: [current] } = await db.query<{ serial: string | null }>('SELECT serial FROM events WHERE id=$1', [itemId])
    if (current.serial && current.serial !== request.serial) throw new HttpError(409, 'У изделия уже другой серийный номер.')
    if (!current.serial) await editItemSerial(db, author, itemId, null, request.serial)
  }
  const { rows: [defect] } = await db.query<{ defect_number: string }>(`
    INSERT INTO events(id,batch_id,actor,kind,item_id,tapped_at,defect_subject,defect_detail,serial)
    SELECT $1,$2,$3,'defect',$4,clock_timestamp(),$5,$6,serial FROM events WHERE id=$4 RETURNING defect_number
  `, [request.id,item.batch_id,author.id,itemId,request.subject,request.detail])
  await db.query('UPDATE batches SET good=good-1,defects=defects+1 WHERE id=$1',[item.batch_id])
  await saveMoreReasons(db, defect.defect_number, request.more)
  // Брак вынимают из коробки, пока она не на палете: иначе после ремонта он вернулся бы в старую коробку.
  // Коробку изделия собирали на том же счётчике, его блокировка уже взята.
  await db.query(`UPDATE box_items bi SET released_at=transaction_timestamp() FROM boxes bx
    WHERE bi.item_id=$1 AND bi.released_at IS NULL AND bx.id=bi.box_id AND bx.pallet_id IS NULL`, [itemId])
  return { ok:true, defectCode: await defectCode(db, defect.defect_number) }
}

export async function transitionRepair(db: PoolClient, author: Member, code: string, request: {
  id: string; revision: number; status: RepairStep; assignee?: string; comment: string
}) {
  const ticket = await resolveTicket(db,code)
  const { rows: [source] } = await db.query<{
    batch_id: string; counter_id: string; item_id: string | null; correction_id: string | null; actor: string; source_at: Date
  }>(`
    SELECT e.batch_id,b.counter_id,e.item_id,NULL::uuid AS correction_id,u.actor,u.recorded_at AS source_at
    FROM events e JOIN events u ON u.id=e.item_id JOIN batches b ON b.id=e.batch_id WHERE e.defect_number=$1
    UNION ALL
    SELECT c.batch_id,b.counter_id,NULL,c.id,r.actor,r.source_at FROM count_corrections c
    JOIN batches b ON b.id=c.batch_id JOIN count_correction_entries r ON r.correction_id=c.id AND r.source_id=c.id
    WHERE c.defect_number=$1
  `,[ticket.number])
  if (!source) throw new HttpError(404,'Брак не найден.')
  // Match the lock order used by counting and manual corrections.
  await db.query('SELECT pg_advisory_xact_lock(741060114, hashtext($1))',[author.id])
  await db.query('SELECT id FROM counters WHERE id=$1 FOR UPDATE',[source.counter_id])
  await db.query('SELECT pg_advisory_xact_lock(741060117, hashtext($1))',[ticket.number+':'+ticket.unit])
  const report = await findReport(db,author,ticket)
  const previous = await db.query(
    'SELECT FROM defect_workflow WHERE id=$1 AND defect_number=$2 AND unit=$3 AND actor=$4 AND status=$5 AND comment=$6 AND version=$7 AND ($8::text IS NULL OR assignee=$8)',
    [request.id,ticket.number,ticket.unit,author.id,request.status,request.comment,request.revision+1,request.assignee??null])
  if (previous.rowCount) return findDefect(author,code,db)
  if ((await db.query('SELECT FROM defect_workflow WHERE id=$1',[request.id])).rowCount) {
    throw new HttpError(409,'Идентификатор действия уже использован.')
  }
  if (request.revision!==report.workflowVersion || report.removed) throw new HttpError(409,'Запись изменилась. Откройте её снова.')
  const assignee = request.assignee ?? report.assigneeId ?? author.id
  if (!repairActions[report.status].some(([status]) => status === request.status)) {
    throw new HttpError(409,'Такой переход сейчас недоступен.')
  }
  if (request.assignee && assignee !== report.assigneeId && assignee !== author.id) {
    if (!manager(author.role) && report.reporterId !== author.id) {
      throw new HttpError(403,'Назначать другого сотрудника может автор записи или администратор.')
    }
    const responsible = await member(db,assignee)
    if (!responsible?.active || responsible.role==='viewer') throw new HttpError(400,'Выберите действующего оператора или администратора.')
  }
  if (request.status==='good') {
    const shift = await activeShift(db,author.id)
    const { rows: [batch] } = await db.query(`SELECT b.good,b.defects,b.label,b.target,b.mode,c.name
      FROM batches b JOIN counters c ON c.id=b.counter_id WHERE b.id=$1 AND b.deleted_at IS NULL`,[source.batch_id])
    if (!batch || batch.defects<1) throw new HttpError(409,'Единица больше не числится в браке.')
    const before = { good:batch.good,defects:batch.defects,label:batch.label,target:batch.target,mode:batch.mode }
    const after = { ...before,good:before.good+1,defects:before.defects-1 }
    await db.query(`INSERT INTO count_corrections(id,batch_id,editor,shift_id,counter_name,reason,before_values,after_values,action)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,'edit')`,
      [request.id,source.batch_id,author.id,shift,batch.name,['Возврат из ремонта', report.code, request.comment].filter(Boolean).join(' · '),before,after])
    if (source.item_id) {
      await db.query(`INSERT INTO count_correction_entries(correction_id,source_id,actor,source_at,good_delta,defects_delta)
        VALUES($1,$2,$3,$4,1,-1)`,[request.id,source.item_id,source.actor,source.source_at])
    } else {
      await db.query(`INSERT INTO count_correction_entries(correction_id,source_id,actor,source_at,good_delta,defects_delta)
        VALUES($1,$2,$3,$4,0,-1),($1,$1,$3,$4,1,0)`,[request.id,source.correction_id,source.actor,source.source_at])
    }
    await db.query(`INSERT INTO defect_accounting_exclusions VALUES($1,int8range($2::bigint,$2::bigint+1),true)`,[ticket.number,ticket.unit])
    await db.query('UPDATE batches SET good=$2,defects=$3 WHERE id=$1',[source.batch_id,after.good,after.defects])
  }
  await db.query(`INSERT INTO defect_workflow(id,defect_number,unit,version,status,assignee,actor,comment)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[request.id,ticket.number,ticket.unit,request.revision+1,request.status,assignee,author.id,request.comment])
  return findDefect(author,code,db)
}
