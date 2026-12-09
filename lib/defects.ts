import type { PoolClient } from 'pg'
import { database, ensureSerialAvailable, HttpError } from './db'
import { editItemSerial } from './item-serials'
import type { DefectReport, DefectTicket, DefectTicketEdit, DefectValues, Member } from './types'
import { manager } from './types'

type Filters = { counter?: string; defectBatch?: string; actor?: string; from?: string; to?: string; offset: number; repairZone?: string; allDefects?: boolean }
type Queryable = Pick<PoolClient, 'query'>
export type Ticket = { number: string; unit: number }

function parseListCode(raw: string) {
  const code = raw.trim().replace(/[‐‑‒–—−]/gu, '-').replace(/\s+/gu, ' ')
  const match = /^[БB]-(.+)-([0-9]{1,19})$/iu.exec(code)
  if (!match) return undefined
  const number = BigInt(match[2])
  if (number < 1n || number >= 9223372036854775807n) return undefined
  return { list: match[1].trim(), number: number.toString() }
}

async function resolveListNumber(db: Queryable, listKey: string, number: string) {
  const { rows: [ticket] } = await db.query<Ticket>(`
    SELECT number,unit FROM (
      SELECT defect_number AS number,unit,1 AS priority FROM defect_list_positions WHERE list_key=$1 AND number=$2
      UNION ALL
      SELECT defect_number,unit,2 FROM defect_list_aliases WHERE list_key=$1 AND number=$2
      UNION ALL
      SELECT defect_number,first_unit+($2::bigint-lower(span))::int,3
      FROM defect_list_ranges WHERE list_key=$1 AND span @> $2::bigint
    ) matches ORDER BY priority LIMIT 1
  `, [listKey, number])
  return ticket
}

export async function resolveTicket(db: Queryable, code: string): Promise<Ticket> {
  const listed = parseListCode(code)
  if (!listed) throw new HttpError(400, 'Введите номер в формате Б-Название счётчика-Номер, например Б-Мониторы-16.')
  const { rows: [{ key }] } = await db.query<{ key: string }>('SELECT pik_defect_list_key($1) AS key', [listed.list])
  const ticket = await resolveListNumber(db, key, listed.number)
  if (!ticket) throw new HttpError(404, 'Брак с таким номером не найден.')
  return ticket
}

async function defectReports(viewer: Member, filters: Filters, ticket?: Ticket, db: Queryable = database(), limit = 30) {
  const result = await db.query<DefectReport>(`
    WITH sources AS (
      SELECT e.id,e.defect_number,e.item_id AS source_id,e.actor,e.recorded_at AS at,
        e.defect_subject AS subject,e.defect_detail AS detail,e.serial,e.batch_id,1 AS original,unit.actor AS item_actor
      FROM events e LEFT JOIN events unit ON unit.id=e.item_id
      WHERE e.defect_number IS NOT NULL AND ($1::bigint IS NULL OR e.defect_number=$1)
      UNION ALL
      SELECT c.id,c.defect_number,e.source_id,e.actor,c.recorded_at,c.defect_subject,c.defect_detail,NULL::text,c.batch_id,e.defects_delta,NULL::text
      FROM count_corrections c JOIN count_correction_entries e ON e.correction_id=c.id AND e.source_id=c.id
      WHERE e.defects_delta > 0 AND c.defect_number IS NOT NULL AND ($1::bigint IS NULL OR c.defect_number=$1)
    ), reports AS (
      SELECT d.*,m.name AS "memberName",c.name AS "counterName",c.id AS "counterId",c.zone_id AS "zoneId",b.number,b.label,b.mode,
        b.deleted_at IS NOT NULL AS "batchDeleted", spans.units
      FROM sources d JOIN batches b ON b.id=d.batch_id JOIN counters c ON c.id=b.counter_id JOIN members m ON m.id=d.actor
      CROSS JOIN LATERAL (
        SELECT unnest(CASE WHEN $1 IS NOT NULL THEN int8multirange(int8range($2::bigint,$2::bigint+1))
          ELSE int8multirange(CASE WHEN original=1 THEN int8range(0,1) ELSE int8range(1,original::bigint+1) END)
            -COALESCE((SELECT range_agg(units) FROM defect_accounting_exclusions
              WHERE defect_number=d.defect_number AND NOT repaired),'{}'::int8multirange)
            -CASE WHEN $12::text IS NULL THEN '{}'::int8multirange ELSE COALESCE((
              SELECT range_agg(int8range(unit::bigint,unit::bigint+1))
              FROM (
                SELECT DISTINCT ON (unit) unit,status FROM defect_workflow
                WHERE defect_number=d.defect_number ORDER BY unit,version DESC
              ) latest_status
              WHERE status IN ('good','scrapped')
            ),'{}'::int8multirange) END
          END) AS units
      ) spans
      WHERE ($4::uuid IS NULL OR c.id=$4) AND ($11::uuid IS NULL OR b.id=$11)
        -- Очередь ремонта: брак позиций, чей брак уходит в этот ремонт, ещё не годный и не списанный.
        AND ($12::text IS NULL OR c.zone_id=$12 OR c.zone_id IN (SELECT id FROM zones WHERE repair_zone=$12))
        AND ($5::text IS NULL OR d.actor=$5)
        AND ($6::timestamptz IS NULL OR d.at >= $6)
        AND ($7::timestamptz IS NULL OR d.at < $7)
        AND (CASE WHEN $1 IS NULL THEN b.deleted_at IS NULL WHEN original=1 THEN $2=0 ELSE $2 BETWEEN 1 AND original END)
    ), ranked AS (
      SELECT reports.*,
        COALESCE(sum(upper(units)-lower(units)) OVER (
          ORDER BY at DESC,id DESC,lower(units) ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
        ),0) AS skipped
      FROM reports
    ), page AS (
      SELECT ranked.*,position::int AS unit
      FROM ranked CROSS JOIN LATERAL generate_series(
        lower(units)+GREATEST(0,$8::bigint-skipped), LEAST(upper(units)-1,lower(units)+$8::bigint+$13::bigint-skipped)
      ) AS position
      WHERE skipped < $8::bigint+$13::bigint+1 AND skipped+upper(units)-lower(units) > $8::bigint
    )
    SELECT page.id,page.at,"memberName","counterName","counterId","zoneId",page.number,label,mode,"batchDeleted",COALESCE(serials.serial,page.serial) AS serial,
      COALESCE(latest.subject,page.subject) AS subject,COALESCE(latest.detail,page.detail) AS detail,
      COALESCE(work.status IN ('good','scrapped'),latest.closed,false) AS closed,COALESCE(latest.revision,0) AS revision,
      COALESCE(work.status,'new') AS status,
      COALESCE(work.version,0) AS "workflowVersion",work.assignee AS "assigneeId",assignee.name AS "assigneeName",
      page.actor AS "reporterId",
      CASE WHEN page.unit=0 THEN (SELECT COALESCE(jsonb_agg(jsonb_build_object('subject',r.subject,'detail',r.detail) ORDER BY r.position),'[]')
        FROM defect_reasons r WHERE r.defect_number=page.defect_number) ELSE '[]'::jsonb END AS "moreReasons",
      $3::boolean AS "canEdit",
      ($3::boolean AND ($9::boolean OR page.item_actor IS NULL OR page.item_actor=$10)) AS "canEditSerial",
      1 AS quantity,
      'Б-' || list.name || '-' || (lower(numbering.span)+page.unit-numbering.first_unit) AS "originalCode",
      'Б-' || list.name || '-' || COALESCE(placement.number,latest.list_number,lower(numbering.span)+page.unit-numbering.first_unit) AS code,
      "batchDeleted" OR EXISTS (SELECT FROM defect_accounting_exclusions
        WHERE defect_number=page.defect_number AND NOT repaired AND units @> page.unit::bigint)
        OR (work.status='good' AND EXISTS (SELECT FROM count_correction_entries r
          WHERE r.source_id=CASE WHEN page.serial IS NOT NULL OR page.source_id<>page.id THEN page.source_id ELSE work.id END
          GROUP BY r.source_id HAVING SUM(r.good_delta+r.defects_delta)<CASE WHEN page.source_id=page.id THEN 1 ELSE 0 END))
        AS removed
    FROM page JOIN defect_list_ranges numbering ON numbering.defect_number=page.defect_number
      AND page.unit >= numbering.first_unit AND page.unit-numbering.first_unit < upper(numbering.span)-lower(numbering.span)
    JOIN defect_lists list ON list.key=numbering.list_key
    LEFT JOIN defect_position_serials serials ON serials.defect_number=page.defect_number AND serials.unit=page.unit
    LEFT JOIN defect_list_positions placement ON placement.defect_number=page.defect_number AND placement.unit=page.unit
    LEFT JOIN LATERAL (
      SELECT subject,detail,closed,revision,list_number FROM defect_ticket_edits
      WHERE defect_number=page.defect_number AND unit=page.unit
      ORDER BY revision DESC LIMIT 1
    ) latest ON true
    LEFT JOIN LATERAL (
      SELECT id,status,version,assignee FROM defect_workflow
      WHERE defect_number=page.defect_number AND unit=page.unit ORDER BY version DESC LIMIT 1
    ) work ON true
    LEFT JOIN members assignee ON assignee.id=work.assignee
    ORDER BY page.at DESC,page.id DESC,page.unit
  `, [ticket?.number ?? null, ticket?.unit ?? 0, viewer.role !== 'viewer',
    filters.counter ?? null, filters.actor ?? null, filters.from ?? null, filters.to ?? null, filters.offset, manager(viewer.role), viewer.id, filters.defectBatch ?? null, filters.repairZone ?? null, limit])
  return result.rows
}

export const DEFECT_REPORT_MAX = 2000

export async function defectSummary(viewer: Member, filters: Filters) {
  // «Весь период»: отдаём до 2000 записей разом — фильтры и разбивку по причинам считает экран.
  const limit = filters.allDefects ? DEFECT_REPORT_MAX : 30
  const reports = await defectReports(viewer, filters, undefined, database(), limit)
  return { defectReports: reports.slice(0, limit), defectMore: reports.length > limit }
}

export async function findReport(db: Queryable, viewer: Member, ticket: Ticket) {
  const [report] = await defectReports(viewer, { offset: 0 }, ticket, db)
  if (!report) throw new HttpError(404, 'Брак с таким номером не найден.')
  return report
}

async function withHistory(db: Queryable, report: DefectReport, ticket: Ticket): Promise<DefectTicket> {
  const history = await db.query<DefectTicketEdit>(`
    SELECT e.revision,m.name AS "editorName",e.edited_at AS at,e.before_values AS before,
      json_build_object('subject',e.subject,'detail',e.detail,'closed',e.closed,'code',e.code,'serial',e.serial) AS after
    FROM defect_ticket_edits e JOIN members m ON m.id=e.editor
    WHERE e.defect_number=$1 AND e.unit=$2 AND e.revision <= $3 ORDER BY e.revision DESC LIMIT 30
  `, [ticket.number, ticket.unit, report.revision])
  const workflow = await db.query<DefectTicket['workflow'][number]>(`
    SELECT w.status,w.at,m.name AS "actorName",a.name AS "assigneeName",w.comment
    FROM defect_workflow w JOIN members m ON m.id=w.actor JOIN members a ON a.id=w.assignee
    WHERE defect_number=$1 AND unit=$2 ORDER BY version
  `, [ticket.number,ticket.unit])
  return { ...report, history: history.rows, workflow: workflow.rows }
}

export async function findDefect(viewer: Member, code: string, db: Queryable = database()) {
  const ticket = await resolveTicket(db, code)
  return withHistory(db, await findReport(db, viewer, ticket), ticket)
}

// Брак ищут по серийнику на изделии: номер «Б-Счётчик-N» хранит старое название счётчика после переименования.
// Серийник штучного брака лежит на событии брака (правка серийника изделия меняет и его), группового — в defect_position_serials.
export async function findDefectsBySerial(viewer: Member, serial: string, db: Queryable = database()) {
  const { rows: tickets } = await db.query<Ticket>(`
    SELECT DISTINCT number,unit FROM (
      SELECT defect_number AS number,0 AS unit,serial FROM events
      WHERE kind='defect' AND defect_number IS NOT NULL AND serial IS NOT NULL
      UNION ALL
      SELECT defect_number,unit,serial FROM defect_position_serials
    ) found
    WHERE upper(serial)=upper($1) OR ($1 ~ '^[0-9]{4}([0-9]{3})?$' AND right(serial,length($1))=$1)
    ORDER BY number DESC,unit DESC LIMIT 20
  `, [serial])
  const reports: DefectReport[] = []
  for (const ticket of tickets) reports.push(...await defectReports(viewer, { offset: 0 }, ticket, db))
  return reports
}

async function reserveNumber(db: PoolClient, target: Ticket, list: string, number: string) {
  const { rows: [prefix] } = await db.query<{ key: string; name: string }>(`
    SELECT l.key,l.name FROM defect_list_ranges r JOIN defect_lists l ON l.key=r.list_key
    WHERE r.defect_number=$1 AND l.key=pik_defect_list_key($2) FOR UPDATE OF l
  `, [target.number, list])
  if (!prefix) throw new HttpError(400, 'Оставьте название счётчика в номере. Можно изменить число после последнего дефиса.')
  const assigned = await resolveListNumber(db, prefix.key, number)
  if (assigned && (assigned.number !== target.number || assigned.unit !== target.unit)) {
    throw new HttpError(409, 'Этот номер брака уже занят в счётчике.')
  }
  if (!assigned) {
    await db.query('INSERT INTO defect_list_aliases (list_key,number,defect_number,unit) VALUES ($1,$2,$3,$4)',
      [prefix.key, number, target.number, target.unit])
    await db.query('UPDATE defect_lists SET next_number=GREATEST(next_number,$2::bigint+1) WHERE key=$1', [prefix.key, number])
  }
  const { rows: [previous] } = await db.query<{ number: string }>(`
    SELECT number FROM defect_list_positions WHERE defect_number=$1 AND unit=$2
  `, [target.number, target.unit])
  if (previous && previous.number !== number) {
    await db.query(`
      INSERT INTO defect_list_aliases (list_key,number,defect_number,unit) VALUES ($1,$2,$3,$4)
      ON CONFLICT (list_key,number) DO UPDATE SET defect_number=excluded.defect_number,unit=excluded.unit
    `, [prefix.key, previous.number, target.number, target.unit])
    await db.query('UPDATE defect_list_positions SET number=$3 WHERE defect_number=$1 AND unit=$2',
      [target.number, target.unit, number])
  }
  return 'Б-' + prefix.name + '-' + number
}

export async function editDefect(db: PoolClient, editor: Member, lookupCode: string, input: Omit<DefectValues, 'closed'> & { revision: number; expectedSerial?: string | null }) {
  if (editor.role === 'viewer') throw new HttpError(403, 'Наблюдатель не может редактировать брак.')
  const ticket = await resolveTicket(db, lookupCode)
  // Serial writes share the counter lock with item edits, taps, and repair transitions.
  const source = input.serial === undefined ? undefined : (await db.query<{ counter: string; item: string | null }>(`
    SELECT b.counter_id AS counter,e.item_id AS item FROM events e JOIN batches b ON b.id=e.batch_id WHERE e.defect_number=$1
    UNION ALL
    SELECT b.counter_id,NULL::uuid FROM count_corrections c JOIN batches b ON b.id=c.batch_id WHERE c.defect_number=$1
  `, [ticket.number])).rows[0]
  if (source) await db.query('SELECT id FROM counters WHERE id=$1 FOR UPDATE', [source.counter])
  await db.query('SELECT pg_advisory_xact_lock(741060117, hashtext($1))', [ticket.number + ':' + ticket.unit])
  const report = await findReport(db, editor, ticket)
  const { subject, detail } = input
  const serial = input.serial ?? report.serial
  const serialChanged = serial !== report.serial
  const requested = parseListCode(input.code ?? report.code)
  if (!requested || BigInt(requested.number) > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new HttpError(400, 'Введите номер в формате Б-Название счётчика-Номер, например Б-Мониторы-16.')
  }
  const code = await reserveNumber(db, ticket, requested.list, requested.number)
  if ((report.subject && !subject) || (report.detail && !detail)) {
    throw new HttpError(400, 'Сохраните предмет и описание брака.')
  }
  if (subject === report.subject && detail === report.detail && code === report.code && !serialChanged) {
    return withHistory(db, report, ticket)
  }
  if (input.revision !== report.revision) throw new HttpError(409, 'Запись уже изменили. Откройте её снова.')
  if (serialChanged && serial && source) {
    if (!report.canEditSerial) throw new HttpError(403, 'Серийный номер может исправить автор пика или администратор.')
    if (report.removed) throw new HttpError(409, 'Позиция снята с учёта.')
    if (input.expectedSerial !== undefined && input.expectedSerial !== report.serial) {
      throw new HttpError(409, 'Номер уже изменили. Откройте запись снова.')
    }
    if (source.item) {
      await editItemSerial(db, editor, source.item, report.serial, serial)
    } else {
      await ensureSerialAvailable(db, source.counter, serial, undefined, ticket)
      await db.query(`
        INSERT INTO defect_position_serials (defect_number,unit,counter_id,serial) VALUES ($1,$2,$3,$4)
        ON CONFLICT (defect_number,unit) DO UPDATE SET serial=excluded.serial
      `, [ticket.number,ticket.unit,source.counter,serial])
    }
  }
  return withHistory(db, await saveDefectEdit(db, editor, ticket, report, { subject, detail, closed: report.closed, code, serial }, requested.number), ticket)
}

async function saveDefectEdit(db: PoolClient, editor: Member, ticket: Ticket, report: DefectReport,
  after: Pick<DefectReport, 'subject' | 'detail' | 'closed' | 'code' | 'serial'>, number: string) {
  const before = { subject: report.subject, detail: report.detail, closed: report.closed, code: report.code, serial: report.serial }
  const { subject, detail, closed, code, serial } = after
  const revision = report.revision + 1
  await db.query(`
    INSERT INTO defect_ticket_edits (defect_number,unit,revision,subject,detail,closed,before_values,editor,code,list_number,serial)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
  `, [ticket.number, ticket.unit, revision, subject, detail, closed, before, editor.id, code, number, serial])
  return { ...report, ...after, revision }
}

type ExpectedDefect = Pick<DefectReport, 'code' | 'originalCode' | 'revision'>

export async function swapDefectNumbers(db: PoolClient, editor: Member, expectedFirst: ExpectedDefect, expectedSecond: ExpectedDefect) {
  const firstCode = expectedFirst.code
  const secondCode = expectedSecond.code
  if (!manager(editor.role)) throw new HttpError(403, 'Менять номера местами могут мастер и администратор.')
  const first = await resolveTicket(db, firstCode)
  const second = await resolveTicket(db, secondCode)
  const lockKeys = [first, second].map(ticket => ticket.number + ':' + ticket.unit).sort()
  if (lockKeys[0] === lockKeys[1]) throw new HttpError(400, 'Выберите две разные карточки.')
  for (const key of lockKeys) await db.query('SELECT pg_advisory_xact_lock(741060117, hashtext($1))', [key])

  const firstReport = await findReport(db, editor, first)
  const secondReport = await findReport(db, editor, second)
  if (firstReport.code !== firstCode || secondReport.code !== secondCode || firstReport.removed || secondReport.removed ||
      firstReport.originalCode !== expectedFirst.originalCode || secondReport.originalCode !== expectedSecond.originalCode ||
      firstReport.revision !== expectedFirst.revision || secondReport.revision !== expectedSecond.revision) {
    throw new HttpError(409, 'Карточки уже изменились. Обновите список.')
  }
  const { rows: [list] } = await db.query<{ key: string }>(`
    SELECT l.key FROM defect_list_ranges a JOIN defect_list_ranges b ON b.list_key=a.list_key
    JOIN defect_lists l ON l.key=a.list_key
    WHERE a.defect_number=$1 AND b.defect_number=$2 FOR UPDATE OF l
  `, [first.number, second.number])
  if (!list) throw new HttpError(400, 'Поменять номера можно внутри одного счётчика.')

  const firstNumber = parseListCode(firstCode)!.number
  const secondNumber = parseListCode(secondCode)!.number
  await db.query(`
    DELETE FROM defect_list_positions WHERE (defect_number,unit) IN (($1,$2),($3,$4))
  `, [first.number, first.unit, second.number, second.unit])
  await db.query(`
    INSERT INTO defect_list_positions (list_key,number,defect_number,unit) VALUES
      ($1,$2,$3,$4),($1,$5,$6,$7)
  `, [list.key, secondNumber, first.number, first.unit, firstNumber, second.number, second.unit])
  const changedFirst = await saveDefectEdit(db, editor, first, firstReport, { ...firstReport, code: secondCode }, secondNumber)
  const changedSecond = await saveDefectEdit(db, editor, second, secondReport, { ...secondReport, code: firstCode }, firstNumber)
  return [changedFirst, changedSecond]
}
