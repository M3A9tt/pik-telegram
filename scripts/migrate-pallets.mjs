import { readFile } from 'node:fs/promises'
import { Pool } from 'pg'

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required')
const pool = new Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 10000 })
const db = await pool.connect()
try {
  await db.query('BEGIN')
  await db.query("SET LOCAL lock_timeout='8s'")
  await db.query('SELECT pg_advisory_xact_lock(741060112)')
  await db.query(await readFile(new URL('../lib/pallets.sql', import.meta.url), 'utf8'))
  await db.query('COMMIT')
  console.log('Pallet schema ready')
} catch (error) {
  await db.query('ROLLBACK')
  throw error
} finally {
  db.release()
  await pool.end()
}
