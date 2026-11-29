import { mkdirSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { Pool } from 'pg'
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres'
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite'
import type { DatabaseOptions } from '../db/kysely-connection'

const schema = 'studio_checkpoints'
// Version of the installed, lockfile-pinned PostgresSaver migration sequence.
const checkpointVersion = 5
async function assertPostgresCheckpoints(pool: Pool) {
  const { rows } = await pool.query('SELECT v FROM studio_checkpoints.checkpoint_migrations ORDER BY v')
  if (rows.map(r => r.v).join(',') !== Array.from({ length: checkpointVersion + 1 }, (_, i) => i).join(','))
    throw new Error('LangGraph checkpoint schema is not current; run init.')
  await pool.query('SELECT checkpoint, metadata FROM studio_checkpoints.checkpoints LIMIT 0')
  await pool.query('SELECT blob FROM studio_checkpoints.checkpoint_blobs LIMIT 0')
  await pool.query('SELECT task_path FROM studio_checkpoints.checkpoint_writes LIMIT 0')
}

function assertSqliteCheckpoints(path: string) {
  const db = new Database(path, { readonly: true, fileMustExist: true })
  try {
    db.prepare('SELECT checkpoint, metadata FROM checkpoints LIMIT 0').all()
    db.prepare('SELECT task_path, value FROM writes LIMIT 0').all()
  } finally { db.close() }
}

export async function assertCheckpointerReady(options: DatabaseOptions, dataDir: string) {
  if (options.backend === 'postgres') {
    const pool = new Pool(options.connection)
    try { await assertPostgresCheckpoints(pool) }
    finally { await pool.end() }
  } else assertSqliteCheckpoints(join(dataDir, 'checkpoints.sqlite'))
}

export async function openCheckpointer(options: DatabaseOptions, dataDir: string, managed = process.env.NT_INIT_MANAGED === '1') {
  if (options.backend === 'postgres') {
    const pool = new Pool(options.connection)
    try {
      const saver = new PostgresSaver(pool, undefined, { schema })
      if (managed) await assertPostgresCheckpoints(pool)
      else await saver.setup()
      return saver
    } catch (error) { await pool.end(); throw error }
  }
  const path = join(dataDir, 'checkpoints.sqlite')
  if (managed) assertSqliteCheckpoints(path)
  else mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const saver = new SqliteSaver(new Database(path, { fileMustExist: managed }))
  if (!managed) chmodSync(path, 0o600)
  return saver
}

export async function initializeCheckpointer(options: DatabaseOptions, dataDir: string) {
  if (options.backend === 'postgres') {
    const pool = new Pool(options.connection)
    try { await new PostgresSaver(pool, undefined, { schema }).setup() }
    finally { await pool.end() }
    return
  }
  const saver = await openCheckpointer(options, dataDir, false) as SqliteSaver
  try { await saver.getTuple({ configurable: { thread_id: '__schema_init__' } }) }
  finally { saver.db.close() }
}
