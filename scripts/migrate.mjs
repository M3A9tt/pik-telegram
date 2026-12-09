import { readFile } from 'node:fs/promises'
import { Pool } from 'pg'
import { defectListSchema } from '../lib/defect-list-schema.mjs'
import { defectPositionsSchema } from '../lib/defect-positions-schema.mjs'
import { serialEditsSchema } from '../lib/serial-edits-schema.mjs'
import { defectSerialsSchema } from '../lib/defect-serials-schema.mjs'
import { repairSchema } from '../lib/repair-schema.mjs'

const preview = process.env.VERCEL_ENV === 'preview' || process.env.VERCEL_TARGET_ENV === 'preview'
const connectionString = preview ? process.env.PIK_PREVIEW_DATABASE_URL_20261205C : process.env.DATABASE_URL
if (!connectionString) throw new Error(preview ? 'PIK_PREVIEW_DATABASE_URL_20261205C is required' : 'DATABASE_URL is required')
if (preview && connectionString === process.env.DATABASE_URL) throw new Error('Preview must use an isolated database')
const pool = new Pool({ connectionString })
const db = await pool.connect()
try {
  await db.query('BEGIN')
  await db.query('SELECT pg_advisory_xact_lock(741060112)')
  await db.query('CREATE TABLE IF NOT EXISTS pik_migrations (version integer PRIMARY KEY)')
  const migrations = ['schema.sql', 'batch-totals.sql', 'shifts.sql', 'piece-counters.sql', 'count-corrections.sql', 'counter-modes.sql', 'personal-counters.sql', 'bulk-counts.sql', 'bulk-entry.sql', 'mass-invites.sql', 'scan-reminders.sql', 'profile-activity.sql', 'defect-numbers.sql', 'batch-close-notes.sql', 'defect-ticket-edits.sql', 'defect-ticket-numbers.sql', 'defect-number-continuation.sql', 'flat-defect-numbers.sql', 'serial-numbers.sql', { name: 'repair schema', sql: repairSchema }]
  // Reconcile databases whose migration ledger already contained version 20 before the repair tables existed.
  migrations.push({ name: 'repair schema reconciliation', sql: repairSchema })
  migrations.push({ name: 'defect numbering by counter', sql: defectListSchema, table: 'defect_list_ranges' })
  migrations.push({ name: 'persistent defect positions', sql: defectPositionsSchema, table: 'defect_list_positions' })
  migrations.push({ name: 'item serial edits', sql: serialEditsSchema, table: 'item_serial_edits' })
  migrations.push({ name: 'serial numbers on defect positions', sql: defectSerialsSchema, table: 'defect_position_serials' })
  migrations.push('defect-groups.sql', 'serial-suffix-indexes.sql', 'workshop-notifications.sql', 'pallets.sql')
  for (const [index, migration] of migrations.entries()) {
    const version = index + 1
    if ((await db.query('SELECT FROM pik_migrations WHERE version = $1', [version])).rowCount) continue
    const installed = typeof migration !== 'string' && migration.table &&
      (await db.query('SELECT to_regclass($1) IS NOT NULL AS present', [migration.table])).rows[0].present
    const sql = typeof migration === 'string'
      ? await readFile(new URL('../lib/' + migration, import.meta.url), 'utf8')
      : migration.sql
    if (!installed) {
      const result = await db.query(sql)
      if (typeof migration !== 'string' && migration.table === 'defect_list_positions') {
        console.log('Monitor defect positions reversed:', result.at(-1).rowCount)
      }
    }
    await db.query('INSERT INTO pik_migrations VALUES ($1)', [version])
    console.log(`Applied migration ${version}: ${typeof migration === 'string' ? migration : migration.name}`)
  }
  // Идемпотентная схема без номера: см. комментарий в shift-schedule.sql.
  await db.query(await readFile(new URL('../lib/shift-schedule.sql', import.meta.url), 'utf8'))
  await db.query(await readFile(new URL('../lib/zones.sql', import.meta.url), 'utf8'))
  await db.query(await readFile(new URL('../lib/undo.sql', import.meta.url), 'utf8'))
  await db.query(await readFile(new URL('../lib/workshop-subscribers.sql', import.meta.url), 'utf8'))
  await db.query(await readFile(new URL('../lib/roles.sql', import.meta.url), 'utf8'))
  await db.query(await readFile(new URL('../lib/attendance.sql', import.meta.url), 'utf8'))
  await db.query(await readFile(new URL('../lib/final-products.sql', import.meta.url), 'utf8'))
  await db.query(await readFile(new URL('../lib/item-notes.sql', import.meta.url), 'utf8'))
  await db.query(await readFile(new URL('../lib/roll-call.sql', import.meta.url), 'utf8'))
  await db.query(await readFile(new URL('../lib/nudges.sql', import.meta.url), 'utf8'))
  await db.query(await readFile(new URL('../lib/telemetry.sql', import.meta.url), 'utf8'))
  await db.query(await readFile(new URL('../lib/defect-alerts.sql', import.meta.url), 'utf8'))
  await db.query(await readFile(new URL('../lib/perf.sql', import.meta.url), 'utf8'))
  await db.query(await readFile(new URL('../lib/pallets.sql', import.meta.url), 'utf8'))
  await db.query(await readFile(new URL('../lib/stations.sql', import.meta.url), 'utf8'))
  await db.query(await readFile(new URL('../lib/defect-reasons.sql', import.meta.url), 'utf8'))
  await db.query('COMMIT')
  console.log('Database schema ready')
} catch (error) {
  await db.query('ROLLBACK')
  throw error
} finally {
  db.release()
  await pool.end()
}
