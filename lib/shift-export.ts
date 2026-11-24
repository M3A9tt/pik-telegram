import type { Pool } from 'pg'
import { HttpError } from './db'

export const shiftFiles = ['output','defects','corrections'] as const
type FileType = typeof shiftFiles[number]

const output = `
  WITH entries AS (
    SELECT e.batch_id,COALESCE(u.actor,e.actor) AS actor,COALESCE(u.recorded_at,e.recorded_at) AS at,
      COALESCE(u.serial,e.serial) AS serial,CASE e.kind WHEN 'unit' THEN 1 WHEN 'defect' THEN -1 ELSE 0 END AS good,
      (e.kind='defect')::int AS defects,(e.kind='close')::int AS closed
    FROM events e LEFT JOIN events u ON u.id=e.item_id
    UNION ALL
    SELECT c.batch_id,e.actor,e.source_at,u.serial,e.good_delta,e.defects_delta,0
    FROM count_correction_entries e JOIN count_corrections c ON c.id=e.correction_id LEFT JOIN events u ON u.id=e.source_id
  )
  SELECT c.name,b.number,b.mode,e.serial,sum(e.good),sum(e.defects),sum(e.good+e.defects),sum(e.closed)
  FROM entries e JOIN shifts s ON s.id=$1 JOIN batches b ON b.id=e.batch_id JOIN counters c ON c.id=b.counter_id
  WHERE e.actor=s.actor AND e.at>=s.started_at AND e.at<COALESCE(s.ended_at,now()) AND b.deleted_at IS NULL
    AND ($2::uuid IS NULL OR c.id=$2)
  GROUP BY c.name,c.id,b.id,b.number,b.mode,e.serial ORDER BY c.name,b.number,e.serial
`

const defects = `
  WITH actions AS (
    SELECT e.defect_number,e.batch_id,e.actor,e.recorded_at AS at,e.serial,e.defect_subject AS subject,e.defect_detail AS detail
    FROM events e WHERE e.kind='defect'
    UNION ALL
    SELECT a.defect_number,a.batch_id,a.editor,a.recorded_at,NULL,a.defect_subject,a.defect_detail
    FROM count_corrections a WHERE defect_number IS NOT NULL
  ), rows AS (
    SELECT a.at,c.name,b.number,a.serial,'Регистрация брака'::text AS action,
      CASE WHEN upper(r.span)-lower(r.span)=1 THEN 'Б-'||l.name||'-'||lower(r.span)
        ELSE 'Б-'||l.name||'-'||lower(r.span)||' — Б-'||l.name||'-'||(upper(r.span)-1) END AS code,
      a.subject,a.detail
    FROM actions a JOIN shifts s ON s.id=$1 JOIN batches b ON b.id=a.batch_id JOIN counters c ON c.id=b.counter_id
    JOIN defect_list_ranges r ON r.defect_number=a.defect_number
    JOIN defect_lists l ON l.key=r.list_key
    WHERE a.actor=s.actor AND a.at>=s.started_at AND a.at<COALESCE(s.ended_at,now())
      AND ($2::uuid IS NULL OR c.id=$2)
    UNION ALL
    SELECT a.at,c.name,b.number,p.serial,'Серийный номер позиции',
      'Б-' || l.name || '-' || COALESCE(
        (SELECT number FROM defect_list_positions WHERE defect_number=p.defect_number AND unit=p.unit),
        (SELECT list_number FROM defect_ticket_edits WHERE defect_number=p.defect_number AND unit=p.unit ORDER BY revision DESC LIMIT 1),
        lower(r.span)+p.unit-r.first_unit),a.subject,a.detail
    FROM actions a JOIN shifts s ON s.id=$1 JOIN batches b ON b.id=a.batch_id JOIN counters c ON c.id=b.counter_id
    JOIN defect_position_serials p ON p.defect_number=a.defect_number
    JOIN defect_list_ranges r ON r.defect_number=a.defect_number
    JOIN defect_lists l ON l.key=r.list_key
    WHERE a.actor=s.actor AND a.at>=s.started_at AND a.at<COALESCE(s.ended_at,now())
      AND ($2::uuid IS NULL OR c.id=$2)
    UNION ALL
    SELECT w.at,c.name,b.number,COALESCE(e.serial,p.serial),
      CASE w.status WHEN 'repair' THEN 'Возврат на ремонт' WHEN 'inspection' THEN 'Возврат на ремонт'
        WHEN 'good' THEN 'Годное после ремонта' ELSE 'Списано' END,
      'Б-' || l.name || '-' || COALESCE(
        (SELECT number FROM defect_list_positions WHERE defect_number=w.defect_number AND unit=w.unit),
        (SELECT list_number FROM defect_ticket_edits
        WHERE defect_number=w.defect_number AND unit=w.unit ORDER BY revision DESC LIMIT 1),
        lower(r.span)+w.unit-r.first_unit),NULL,w.comment
    FROM defect_workflow w JOIN shifts s ON s.id=$1
    LEFT JOIN events e ON e.defect_number=w.defect_number
    LEFT JOIN count_corrections a ON a.defect_number=w.defect_number
    LEFT JOIN defect_position_serials p ON p.defect_number=w.defect_number AND p.unit=w.unit
    JOIN batches b ON b.id=COALESCE(e.batch_id,a.batch_id) JOIN counters c ON c.id=b.counter_id
    JOIN defect_list_ranges r ON r.defect_number=w.defect_number
      AND w.unit>=r.first_unit AND w.unit-r.first_unit<upper(r.span)-lower(r.span)
    JOIN defect_lists l ON l.key=r.list_key
    WHERE w.actor=s.actor AND w.at>=s.started_at AND w.at<COALESCE(s.ended_at,now())
      AND ($2::uuid IS NULL OR c.id=$2)
  )
  SELECT * FROM rows ORDER BY at,name,number,code
`

const corrections = `
  SELECT a.recorded_at,c.name,b.number,a.action,
    COALESCE(a.operation_summary->'before',a.before_values)->>'good',
    COALESCE(a.operation_summary->'before',a.before_values)->>'defects',
    COALESCE(a.operation_summary->'after',a.after_values)->>'good',
    COALESCE(a.operation_summary->'after',a.after_values)->>'defects',a.reason
  FROM count_corrections a JOIN batches b ON b.id=a.batch_id JOIN counters c ON c.id=b.counter_id
  WHERE a.shift_id=$1 AND a.operation_parent IS NULL AND ($2::uuid IS NULL OR c.id=$2)
  ORDER BY a.recorded_at,a.id
`

const files = {
  output: { query: output, serial: 3, columns: ['Счётчик','Партия','Режим','Серийный номер','Годные','Брак','Всего','Закрыто партий'] },
  defects: { query: defects, serial: 3, columns: ['Время UTC','Счётчик','Партия','Серийный номер','Действие','Номер брака','Что забраковано','Комментарий'] },
  corrections: { query: corrections, serial: -1, columns: ['Время UTC','Счётчик','Партия','Тип правки','Годные до','Брак до','Годные после','Брак после','Причина'] },
}

function csvField(value: unknown, serial = false) {
  let text = value instanceof Date ? value.toISOString() : String(value ?? '')
  if (text && (serial || (/^[\s]*[=+@-]/u.test(text) && !/^-?\d+$/.test(text)))) text = "'" + text
  return '"' + text.replaceAll('"','""') + '"'
}

export async function exportShift(db: Pool, shift: string, file: FileType, counter?: string) {
  if (!(await db.query('SELECT FROM shifts WHERE id=$1',[shift])).rowCount) throw new HttpError(404,'Смена не найдена.')
  const { query, columns, serial } = files[file]
  const { rows } = await db.query({ text: query, values: [shift,counter??null], rowMode:'array' })
  const lines = [columns.map(column => csvField(column)).join(';'),
    ...rows.map(row => row.map((value: unknown,index: number) => csvField(value,index===serial)).join(';'))]
  return new Response('\uFEFF'+lines.join('\r\n')+'\r\n', { headers: {
    'Content-Type':'text/csv; charset=utf-8', 'Cache-Control':'no-store',
    'Content-Disposition':`attachment; filename="pik-${file}-${shift}.csv"`,
  } })
}
