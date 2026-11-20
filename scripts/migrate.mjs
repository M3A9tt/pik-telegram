import { readFile } from 'node:fs/promises'
import { Pool } from 'pg'

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required')
const pool = new Pool({ connectionString: process.env.DATABASE_URL })
const db = await pool.connect()
try {
  await db.query('BEGIN')
  await db.query('SELECT pg_advisory_xact_lock(741060112)')
  await db.query('CREATE TABLE IF NOT EXISTS pik_migrations (version integer PRIMARY KEY)')
  const migrations = ['schema.sql', 'batch-totals.sql', 'shifts.sql', 'piece-counters.sql', 'count-corrections.sql', 'counter-modes.sql', 'personal-counters.sql', 'bulk-counts.sql', 'bulk-entry.sql', 'mass-invites.sql', 'scan-reminders.sql', 'profile-activity.sql', 'defect-numbers.sql', 'batch-close-notes.sql', 'defect-ticket-edits.sql', 'defect-ticket-numbers.sql', 'defect-number-continuation.sql', 'flat-defect-numbers.sql', 'serial-numbers.sql', 'repair.sql']
  // Reconcile databases whose migration ledger already contained version 20 before the repair tables existed.
  migrations.push('repair.sql')
  for (const [index, file] of migrations.entries()) {
    const version = index + 1
    if ((await db.query('SELECT FROM pik_migrations WHERE version = $1', [version])).rowCount) continue
    await db.query(await readFile(new URL('../lib/' + file, import.meta.url), 'utf8'))
    await db.query('INSERT INTO pik_migrations VALUES ($1)', [version])
    console.log(`Applied migration ${version}: ${file}`)
  }
  await db.query('COMMIT')
  console.log('Database schema ready')
} catch (error) {
  await db.query('ROLLBACK')
  throw error
} finally {
  db.release()
  await pool.end()
}
