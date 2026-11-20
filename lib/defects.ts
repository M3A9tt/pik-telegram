import type { PoolClient } from 'pg'
import { database, HttpError } from './db'
import type { DefectReport, DefectTicket, DefectTicketEdit, DefectValues, Member } from './types'

type Filters = { counter?: string; actor?: string; from?: string; to?: string; offset: number }
type Queryable = Pick<PoolClient, 'query'>
export type Ticket = { number: string; unit: number }

function parseTicket(code: string): Ticket {
  const match = /^(?:[БB]-\s*)?(\d{1,19})(?:-(\d{1,10}))?$/i.exec(code.trim())
  const unit = Number(match?.[2] ?? 0)
  if (!match || BigInt(match[1]) > 9223372036854775807n || (match[2] && unit === 0) || unit > 2147483647) {
    throw new HttpError(400, 'Введите номер брака, например Б-42 или Б-42-2.')
  }
  return { number: BigInt(match[1]).toString(), unit }
}

export async function resolveTicket(db: Queryable, code: string): Promise<Ticket> {
  const ticket = parseTicket(code)
  if (ticket.unit === 0) {
    const { rows } = await db.query<Ticket>(`
      SELECT defect_number AS number,unit FROM defect_public_aliases WHERE number=$1
      UNION ALL
      SELECT defect_number,first_unit+($1::bigint-lower(span))::int FROM defect_public_ranges WHERE span @> $1::bigint
    `, [ticket.number])
    if (!rows[0]) throw new HttpError(404, 'Брак с таким номером не найден.')
    return rows[0]
  }
  const alias = await db.query<Ticket>(`
    SELECT defect_number AS number,unit FROM defect_ticket_aliases WHERE number=$1 AND number_unit=$2
  `, [ticket.number, ticket.unit])
  return alias.rows[0] ?? ticket
}

async function defectReports(viewer: Member, filters: Filters, ticket?: Ticket, db: Queryable = database()) {
  const result = await db.query<DefectReport>(`
    WITH sources AS (
      SELECT e.id,e.defect_number,e.item_id AS source_id,e.actor,e.recorded_at AS at,
        e.defect_subject AS subject,e.defect_detail AS detail,e.serial,e.batch_id,1 AS original
      FROM events e WHERE e.defect_number IS NOT NULL AND ($1::bigint IS NULL OR e.defect_number=$1)
      UNION ALL
      SELECT c.id,c.defect_number,e.source_id,e.actor,c.recorded_at,c.defect_subject,c.defect_detail,NULL::text,c.batch_id,e.defects_delta
      FROM count_corrections c JOIN count_correction_entries e ON e.correction_id=c.id AND e.source_id=c.id
      WHERE e.defects_delta > 0 AND c.defect_number IS NOT NULL AND ($1::bigint IS NULL OR c.defect_number=$1)
    ), reports AS (
      SELECT d.*,m.name AS "memberName",c.name AS "counterName",b.number,b.label,b.mode,
        b.deleted_at IS NOT NULL AS "batchDeleted", spans.units
      FROM sources d JOIN batches b ON b.id=d.batch_id JOIN counters c ON c.id=b.counter_id JOIN members m ON m.id=d.actor
      CROSS JOIN LATERAL (
        SELECT unnest(CASE WHEN $1 IS NOT NULL THEN int8multirange(int8range($2::bigint,$2::bigint+1))
          ELSE int8multirange(CASE WHEN original=1 THEN int8range(0,1) ELSE int8range(1,original::bigint+1) END)
            -COALESCE((SELECT range_agg(units) FROM defect_accounting_exclusions
              WHERE defect_number=d.defect_number AND NOT repaired),'{}'::int8multirange)
          END) AS units
      ) spans
      WHERE ($4::uuid IS NULL OR c.id=$4)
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
        lower(units)+GREATEST(0,$8::bigint-skipped), LEAST(upper(units)-1,lower(units)+$8::bigint+30-skipped)
      ) AS position
      WHERE skipped < $8::bigint+31 AND skipped+upper(units)-lower(units) > $8::bigint
    )
    SELECT page.id,page.at,"memberName","counterName",number,label,mode,"batchDeleted",page.serial,
      COALESCE(latest.subject,page.subject) AS subject,COALESCE(latest.detail,page.detail) AS detail,
      COALESCE(work.status IN ('good','scrapped'),latest.closed,false) AS closed,COALESCE(latest.revision,0) AS revision,
      COALESCE(work.status,CASE WHEN latest.closed THEN 'legacyClosed' ELSE 'new' END) AS status,
      COALESCE(work.version,0) AS "workflowVersion",work.assignee AS "assigneeId",assignee.name AS "assigneeName",
      page.actor AS "reporterId",
      $3::boolean AS "canEdit",
      1 AS quantity,
      'Б-' || (lower(numbering.span)+page.unit-numbering.first_unit) AS "originalCode",
      'Б-' || COALESCE(latest.public_number,lower(numbering.span)+page.unit-numbering.first_unit) AS code,
      "batchDeleted" OR EXISTS (SELECT FROM defect_accounting_exclusions
        WHERE defect_number=page.defect_number AND NOT repaired AND units @> page.unit::bigint)
        OR (work.status='good' AND EXISTS (SELECT FROM count_correction_entries r
          WHERE r.source_id=CASE WHEN page.serial IS NOT NULL OR page.source_id<>page.id THEN page.source_id ELSE work.id END
          GROUP BY r.source_id HAVING SUM(r.good_delta+r.defects_delta)<CASE WHEN page.source_id=page.id THEN 1 ELSE 0 END))
        AS removed
    FROM page JOIN defect_public_ranges numbering ON numbering.defect_number=page.defect_number
      AND page.unit >= numbering.first_unit AND page.unit-numbering.first_unit < upper(numbering.span)-lower(numbering.span)
    LEFT JOIN LATERAL (
      SELECT subject,detail,closed,revision,public_number FROM defect_ticket_edits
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
    filters.counter ?? null, filters.actor ?? null, filters.from ?? null, filters.to ?? null, filters.offset])
  return result.rows
}

export async function defectSummary(viewer: Member, filters: Filters) {
  const reports = await defectReports(viewer, filters)
  return { defectReports: reports.slice(0, 30), defectMore: reports.length > 30 }
}

export async function findReport(db: Queryable, viewer: Member, ticket: Ticket) {
  const [report] = await defectReports(viewer, { offset: 0 }, ticket, db)
  if (!report) throw new HttpError(404, 'Брак с таким номером не найден.')
  return report
}

async function withHistory(db: Queryable, report: DefectReport, ticket: Ticket): Promise<DefectTicket> {
  const history = await db.query<DefectTicketEdit>(`
    SELECT e.revision,m.name AS "editorName",e.edited_at AS at,e.before_values AS before,
      json_build_object('subject',e.subject,'detail',e.detail,'closed',e.closed,'code',e.code) AS after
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

async function reserveNumber(db: PoolClient, target: Ticket, number: string) {
  await db.query('SELECT next_number FROM defect_public_cursor FOR UPDATE')
  const existing = await db.query<Ticket>(`
    SELECT defect_number AS number,unit FROM defect_public_aliases WHERE number=$1
  `, [number])
  const alias = existing.rows[0]
  if (alias) {
    if (alias.number === target.number && alias.unit === target.unit) return
    throw new HttpError(409, 'Этот номер брака уже занят.')
  }
  if ((await db.query('SELECT FROM defect_public_ranges WHERE span @> $1::bigint', [number])).rowCount) {
    throw new HttpError(409, 'Этот номер брака уже занят.')
  }
  await db.query('INSERT INTO defect_public_aliases (number,defect_number,unit) VALUES ($1,$2,$3)', [number,target.number,target.unit])
  await db.query('UPDATE defect_public_cursor SET next_number=GREATEST(next_number,$1::bigint+1)', [number])
}

export async function editDefect(db: PoolClient, editor: Member, lookupCode: string, input: DefectValues & { revision: number }) {
  if (editor.role === 'viewer') throw new HttpError(403, 'Наблюдатель не может редактировать брак.')
  const ticket = await resolveTicket(db, lookupCode)
  await db.query('SELECT pg_advisory_xact_lock(741060117, hashtext($1))', [ticket.number + ':' + ticket.unit])
  const report = await findReport(db, editor, ticket)
  const before = { subject: report.subject, detail: report.detail, closed: report.closed, code: report.code }
  const { subject, detail, closed } = input
  if (report.workflowVersion && closed !== report.closed) {
    throw new HttpError(409, 'Измените состояние через маршрут ремонта.')
  }
  const requested = parseTicket(input.code ?? report.code)
  if (requested.unit || requested.number === '0' || BigInt(requested.number) > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new HttpError(400, 'Укажите номер без суффикса, например Б-42.')
  }
  const code = 'Б-' + requested.number
  if ((report.subject && !subject) || (report.detail && !detail)) {
    throw new HttpError(400, 'Сохраните предмет и описание брака.')
  }
  if (subject === before.subject && detail === before.detail && closed === before.closed && code === before.code) {
    return withHistory(db, report, ticket)
  }
  if (input.revision !== report.revision) throw new HttpError(409, 'Запись уже изменили. Откройте её снова.')
  if (code !== before.code && code !== report.originalCode) await reserveNumber(db, ticket, requested.number)
  const revision = report.revision + 1
  await db.query(`
    INSERT INTO defect_ticket_edits (defect_number,unit,revision,subject,detail,closed,before_values,editor,code,public_number)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
  `, [ticket.number, ticket.unit, revision, subject, detail, closed, before, editor.id, code, requested.number])
  return withHistory(db, { ...report, subject, detail, closed, revision, code }, ticket)
}
