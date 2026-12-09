import type { Pool } from 'pg'
import type { DefectDetails } from './types'

export async function defectSuggestions(db: Pool, counter: string, query: string): Promise<DefectDetails[]> {
  const { rows } = await db.query<DefectDetails>(`
    WITH sources AS (
      SELECT e.defect_number,e.defect_subject AS subject,e.defect_detail AS detail,e.recorded_at AS at
      FROM batches b JOIN events e ON e.batch_id=b.id
      WHERE b.counter_id=$1 AND b.deleted_at IS NULL AND e.defect_number IS NOT NULL
      UNION ALL
      SELECT c.defect_number,c.defect_subject,c.defect_detail,c.recorded_at
      FROM batches b JOIN count_corrections c ON c.batch_id=b.id
      WHERE b.counter_id=$1 AND b.deleted_at IS NULL AND c.defect_number IS NOT NULL
    ), descriptions AS (
      SELECT subject,detail,at FROM sources
      UNION ALL
      SELECT e.subject,e.detail,e.edited_at
      FROM sources s JOIN defect_ticket_edits e ON e.defect_number=s.defect_number
      WHERE NOT EXISTS (
        SELECT FROM defect_ticket_edits newer WHERE newer.defect_number=e.defect_number
          AND newer.unit=e.unit AND newer.revision>e.revision
      )
      UNION ALL
      SELECT r.subject,r.detail,s.at FROM sources s JOIN defect_reasons r ON r.defect_number=s.defect_number
    ), normalized AS (
      SELECT *, replace(pik_defect_list_key(regexp_replace(btrim(subject),'[[:space:]]+',' ','g')), 'ё','е') AS subject_key,
        replace(pik_defect_list_key(regexp_replace(btrim(detail),'[[:space:]]+',' ','g')), 'ё','е') AS detail_key
      FROM descriptions WHERE length(btrim(subject)) BETWEEN 1 AND 80 AND length(btrim(detail)) BETWEEN 1 AND 300
    ), matches AS (
      SELECT *, count(*) OVER (PARTITION BY subject_key,detail_key) AS frequency,
        row_number() OVER (PARTITION BY subject_key,detail_key ORDER BY at DESC,subject,detail) AS version
      FROM normalized n WHERE NOT EXISTS (
        SELECT FROM regexp_split_to_table(replace(pik_defect_list_key($2),'ё','е'), '[[:space:][:punct:]—–]+') AS word
        WHERE word <> '' AND strpos(n.subject_key || ' ' || n.detail_key,word)=0
      )
    )
    SELECT subject,detail FROM matches WHERE version=1
    ORDER BY frequency DESC,at DESC,subject,detail LIMIT 5
  `, [counter, query])
  return rows
}
