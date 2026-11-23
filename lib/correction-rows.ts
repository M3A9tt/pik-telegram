import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { HttpError } from './db'
import type { Correction, CountValues, DefectDetails, DefectGroup } from './types'

export function resolveDefectGroups(quantity: number, groups?: DefectGroup[], report?: DefectDetails) {
  if (groups === undefined) {
    if (quantity === 0) return []
    if (!report) throw new HttpError(400, 'Заполните отчёт о браке.')
    return [{ ...report, quantity }]
  }
  if (report || groups.reduce((sum, group) => sum + group.quantity, 0) !== quantity) {
    throw new HttpError(400, 'Сумма групп должна совпадать с количеством нового брака.')
  }
  return groups
}

type Values = Correction['before'] & CountValues

export function correctionRows(id: string, batch: string, before: Values, after: Values, groups: DefectGroup[]) {
  const operation = groups.length > 1 ? { before, after, defectGroups: groups } : null
  let previous = before
  return (groups.length ? groups : [null]).map((group, index) => {
    const next = group ? { ...after, defects: previous.defects + group.quantity } : after
    const row = {
      id: index === 0 ? id : randomUUID(),
      batch_id: batch,
      before_values: previous,
      after_values: next,
      good_delta: Math.max(0, next.good - previous.good),
      defects_delta: Math.max(0, next.defects - previous.defects),
      subject: group?.subject ?? null,
      detail: group?.detail ?? null,
      operation_parent: index === 0 ? null : id,
      operation_summary: index === 0 ? operation : null,
    }
    previous = next
    return row
  })
}

export async function insertCorrectionRows(db: PoolClient, rows: ReturnType<typeof correctionRows>, context: {
  actor: string; shift: string; counterName: string; reason: string; action: Correction['action']
  recordedAt?: Date; sourceAt?: Date | null
}) {
  if (!rows.length) return
  await db.query(`
    WITH planned AS MATERIALIZED (
      SELECT * FROM ROWS FROM (jsonb_to_recordset($1::jsonb) AS (
        id uuid,batch_id uuid,before_values jsonb,after_values jsonb,good_delta int,defects_delta int,
        subject text,detail text,operation_parent uuid,operation_summary jsonb
      )) WITH ORDINALITY
    ), created AS (
      INSERT INTO count_corrections (
        id,batch_id,editor,shift_id,counter_name,reason,before_values,after_values,action,defect_subject,defect_detail,
        recorded_at,operation_parent,operation_summary
      )
      SELECT id,batch_id,$2,$3,$4,$5,before_values,after_values,$6,subject,detail,
        COALESCE($7::timestamptz,statement_timestamp()),operation_parent,operation_summary
      FROM planned ORDER BY ordinality
      RETURNING id,recorded_at
    )
    INSERT INTO count_correction_entries (correction_id,source_id,actor,source_at,good_delta,defects_delta)
    SELECT created.id,created.id,$2,COALESCE($8::timestamptz,created.recorded_at),planned.good_delta,planned.defects_delta
    FROM planned JOIN created USING (id)
    WHERE good_delta > 0 OR defects_delta > 0
  `, [JSON.stringify(rows), context.actor, context.shift, context.counterName, context.reason,
    context.action, context.recordedAt ?? null, context.sourceAt ?? null])
}
