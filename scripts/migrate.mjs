import { readFile } from 'node:fs/promises'
import { Pool } from 'pg'
import { defectListSchema } from '../lib/defect-list-schema.mjs'
import { defectPositionsSchema } from '../lib/defect-positions-schema.mjs'
import { serialEditsSchema } from '../lib/serial-edits-schema.mjs'
import { defectSerialsSchema } from '../lib/defect-serials-schema.mjs'
import { repairSchema } from '../lib/repair-schema.mjs'

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required')
const pool = new Pool({ connectionString: process.env.DATABASE_URL })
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
  migrations.push('defect-groups.sql', 'serial-suffix-indexes.sql', 'workshop-notifications.sql')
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
  await db.query(await readFile(new URL('../lib/stations.sql', import.meta.url), 'utf8'))
  await db.query('COMMIT')
  console.log('Database schema ready')
} catch (error) {
  await db.query('ROLLBACK')
  throw error
} finally {
  db.release()
  await pool.end()
}
