import type { PoolClient } from 'pg'
import { database, transaction } from './db'
import { repairSchema } from './repair-schema.mjs'

type Queryable = Pick<PoolClient, 'query'>

async function schemaExists(db: Queryable) {
  const { rows } = await db.query<{ ready: boolean }>(`
    SELECT to_regclass('defect_workflow') IS NOT NULL
      AND to_regclass('defect_accounting_exclusions') IS NOT NULL AS ready
  `)
  return rows[0].ready
}

let ready: Promise<void> | undefined

export function ensureRepairSchema() {
  return ready ??= verifyRepairSchema().catch(error => {
    ready = undefined
    throw error
  })
}

async function verifyRepairSchema() {
  if (await schemaExists(database())) return
  await transaction(async db => {
    // Share the migration lock with the build and other serverless instances.
    await db.query('SELECT pg_advisory_xact_lock(741060112)')
    if (await schemaExists(db)) return
    await db.query(repairSchema)
  })
}
