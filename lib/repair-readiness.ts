import type { PoolClient } from 'pg'
import { database, transaction } from './db'
import { defectListSchema } from './defect-list-schema.mjs'
import { defectPositionsSchema } from './defect-positions-schema.mjs'
import { serialEditsSchema } from './serial-edits-schema.mjs'
import { defectSerialsSchema } from './defect-serials-schema.mjs'
import { repairSchema } from './repair-schema.mjs'

type Queryable = Pick<PoolClient, 'query'>

async function schemaExists(db: Queryable) {
  const { rows } = await db.query<{ repair: boolean; lists: boolean; positions: boolean; serialEdits: boolean; defectSerials: boolean }>(`
    SELECT to_regclass('defect_workflow') IS NOT NULL
      AND to_regclass('defect_accounting_exclusions') IS NOT NULL AS repair,
      to_regclass('defect_list_ranges') IS NOT NULL AS lists,
      to_regclass('defect_list_positions') IS NOT NULL AS positions,
      to_regclass('item_serial_edits') IS NOT NULL AS "serialEdits",
      to_regclass('defect_position_serials') IS NOT NULL AS "defectSerials"
  `)
  return rows[0]
}

let ready: Promise<void> | undefined

export function ensureRepairSchema() {
  return ready ??= verifyRepairSchema().catch(error => {
    ready = undefined
    throw error
  })
}

async function verifyRepairSchema() {
  const state = await schemaExists(database())
  if (state.repair && state.lists && state.positions && state.serialEdits && state.defectSerials) return
  await transaction(async db => {
    // Share the migration lock with the build and other serverless instances.
    await db.query('SELECT pg_advisory_xact_lock(741060112)')
    const current = await schemaExists(db)
    if (!current.repair) await db.query(repairSchema)
    if (!current.lists) await db.query(defectListSchema)
    if (!current.serialEdits) await db.query(serialEditsSchema)
    if (!current.positions) {
      const result = await db.query(defectPositionsSchema)
      if (Array.isArray(result)) console.info('Monitor defect positions reversed:', result.at(-1)?.rowCount)
    }
    if (!current.defectSerials) await db.query(defectSerialsSchema)
  })
}
