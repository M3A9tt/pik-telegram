import type { PoolClient } from 'pg'
import { database, HttpError } from './db'
import type { DefectReport, DefectTicket, DefectTicketEdit, DefectValues, Member } from './types'

type Filters = { counter?: string; actor?: string; from?: string; to?: string; offset: number }
type Queryable = Pick<PoolClient, 'query'>
type Ticket = { number: string; unit: number }

function parseTicket(code: string): Ticket {
  const match = /^(?:[БB]-\s*)?(\d{1,19})(?:-(\d{1,10}))?$/i.exec(code.trim())
  const unit = Number(match?.[2] ?? 0)
  if (!match || BigInt(match[1]) > 9223372036854775807n || (match[2] && unit === 0) || unit > 2147483647) {
    throw new HttpError(400, 'Введите номер брака, например Б-42 или Б-42-2.')
  }
  return { number: match[1], unit }
}

async function defectReports(viewer: Member, filters: Filters, ticket?: Ticket, db: Queryable = database()) {
  const result = await db.query<DefectReport>(`
    WITH sources AS (
      SELECT e.id,e.defect_number,e.item_id AS source_id,e.actor,e.recorded_at AS at,
        e.defect_subject AS subject,e.defect_detail AS detail,e.batch_id,1 AS original
      FROM events e WHERE e.defect_number IS NOT NULL AND ($1::bigint IS NULL OR e.defect_number=$1)
      UNION ALL
      SELECT c.id,c.defect_number,e.source_id,e.actor,c.recorded_at,c.defect_subject,c.defect_detail,c.batch_id,e.defects_delta
      FROM count_corrections c JOIN count_correction_entries e ON e.correction_id=c.id AND e.source_id=c.id
      WHERE e.defects_delta > 0 AND c.defect_number IS NOT NULL AND ($1::bigint IS NULL OR c.defect_number=$1)
    ), reports AS (
      SELECT d.*,m.name AS "memberName",c.name AS "counterName",b.number,b.label,b.mode,
        b.deleted_at IS NOT NULL AS "batchDeleted",
        (d.original + COALESCE(removed.delta,0))::int AS remaining,
        'Б-' || d.defect_number AS prefix
      FROM sources d JOIN batches b ON b.id=d.batch_id JOIN counters c ON c.id=b.counter_id JOIN members m ON m.id=d.actor
      LEFT JOIN LATERAL (SELECT sum(e.defects_delta) AS delta FROM count_correction_entries e
        WHERE e.source_id=d.source_id AND e.defects_delta < 0) removed ON true
      WHERE ($3::boolean OR c.owner_id IS NULL OR c.owner_id=$4)
        AND ($5::uuid IS NULL OR c.id=$5)
        AND ($6::text IS NULL OR d.actor=$6)
        AND ($7::timestamptz IS NULL OR d.at >= $7)
        AND ($8::timestamptz IS NULL OR d.at < $8)
        AND ($1 IS NOT NULL OR b.deleted_at IS NULL)
    )
    SELECT reports.id,at,"memberName","counterName",number,label,mode,"batchDeleted",
      COALESCE(latest.subject,reports.subject) AS subject,COALESCE(latest.detail,reports.detail) AS detail,
      COALESCE(latest.closed,false) AS closed,COALESCE(latest.revision,0) AS revision,
      ($1 IS NULL AND remaining > 1) AS grouped,COALESCE(group_state.closed_count,0) AS "closedCount",
      ($3::boolean OR ($4::text IS NOT NULL AND (actor=$4 OR $10::boolean))) AS "canEdit",
      CASE WHEN $1 IS NOT NULL THEN 1 ELSE remaining END AS quantity,
      prefix || CASE WHEN original=1 THEN '' ELSE '-' || CASE WHEN $1 IS NULL THEN 1 ELSE $2 END END AS code,
      prefix || CASE WHEN original=1 THEN '' ELSE '-' || CASE WHEN $1 IS NULL THEN remaining ELSE $2 END END AS "lastCode",
      "batchDeleted" OR $2 > remaining OR remaining=0 AS removed
    FROM reports
    LEFT JOIN LATERAL (
      SELECT subject,detail,closed,revision FROM defect_ticket_edits
      WHERE defect_number=reports.defect_number
        AND unit=CASE WHEN $1 IS NOT NULL THEN $2 WHEN original=1 THEN 0 ELSE 1 END
        AND ($1 IS NOT NULL OR remaining=1)
      ORDER BY revision DESC LIMIT 1
    ) latest ON true
    LEFT JOIN LATERAL (
      SELECT count(*) FILTER (WHERE closed)::int AS closed_count FROM (
        SELECT DISTINCT ON (unit) unit,closed FROM defect_ticket_edits
        WHERE defect_number=reports.defect_number AND unit BETWEEN 1 AND remaining
          AND $1 IS NULL AND remaining > 1
        ORDER BY unit,revision DESC
      ) current_units
    ) group_state ON true
    WHERE CASE WHEN $1 IS NULL THEN remaining > 0
      WHEN original=1 THEN $2=0 ELSE $2 BETWEEN 1 AND original END
    ORDER BY at DESC,id DESC LIMIT 31 OFFSET $9
  `, [ticket?.number ?? null, ticket?.unit ?? 0, viewer.role === 'admin', viewer.role === 'operator' ? viewer.id : null,
    filters.counter ?? null, filters.actor ?? null, filters.from ?? null, filters.to ?? null, filters.offset, viewer.can_edit_counts])
  return result.rows
}

export async function defectSummary(viewer: Member, filters: Filters) {
  const reports = await defectReports(viewer, filters)
  return { defectReports: reports.slice(0, 30), defectMore: reports.length > 30 }
}

async function findReport(db: Queryable, viewer: Member, ticket: Ticket) {
  const [report] = await defectReports(viewer, { offset: 0 }, ticket, db)
  if (!report) throw new HttpError(404, 'Брак с таким номером не найден.')
  return report
}

async function withHistory(db: Queryable, report: DefectReport, ticket: Ticket): Promise<DefectTicket> {
  const history = await db.query<DefectTicketEdit>(`
    SELECT e.revision,m.name AS "editorName",e.edited_at AS at,e.before_values AS before,
      json_build_object('subject',e.subject,'detail',e.detail,'closed',e.closed) AS after
    FROM defect_ticket_edits e JOIN members m ON m.id=e.editor
    WHERE e.defect_number=$1 AND e.unit=$2 AND e.revision <= $3 ORDER BY e.revision DESC LIMIT 30
  `, [ticket.number, ticket.unit, report.revision])
  return { ...report, history: history.rows }
}

export async function findDefect(viewer: Member, code: string) {
  const db = database()
  const ticket = parseTicket(code)
  return withHistory(db, await findReport(db, viewer, ticket), ticket)
}

export async function editDefect(db: PoolClient, editor: Member, code: string, input: DefectValues & { revision: number }) {
  const ticket = parseTicket(code)
  await db.query('SELECT pg_advisory_xact_lock(741060117, hashtext($1))', [BigInt(ticket.number) + ':' + ticket.unit])
  const report = await findReport(db, editor, ticket)
  if (!report.canEdit) throw new HttpError(403, 'Эту запись может редактировать её автор, администратор или доверенный оператор.')
  const before = { subject: report.subject, detail: report.detail, closed: report.closed }
  const { subject, detail, closed } = input
  if ((report.subject && !subject) || (report.detail && !detail)) {
    throw new HttpError(400, 'Сохраните предмет и описание брака.')
  }
  if (subject === before.subject && detail === before.detail && closed === before.closed) return withHistory(db, report, ticket)
  if (input.revision !== report.revision) throw new HttpError(409, 'Запись уже изменили. Откройте её снова.')
  const revision = report.revision + 1
  await db.query(`
    INSERT INTO defect_ticket_edits (defect_number,unit,revision,subject,detail,closed,before_values,editor)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
  `, [ticket.number, ticket.unit, revision, subject, detail, closed, before, editor.id])
  return withHistory(db, { ...report, subject, detail, closed, revision }, ticket)
}
