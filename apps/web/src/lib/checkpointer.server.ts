import { mkdirSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { Pool } from 'pg'
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres'
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite'
import type { DatabaseOptions } from '../db/kysely-connection'

export async function openCheckpointer(options: DatabaseOptions, dataDir: string) {
  if (options.backend === 'postgres') {
    // Separate schema from app tables and migrations.
    const pool = new Pool(options.connection)
    try {
      await pool.query('CREATE SCHEMA IF NOT EXISTS studio_checkpoints')
      const saver = new PostgresSaver(pool, undefined, { schema: 'studio_checkpoints' })
      await saver.setup()
      return saver
    } catch (error) { await pool.end(); throw error }
  }
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const path = join(dataDir, 'checkpoints.sqlite')
  const saver = SqliteSaver.fromConnString(path)
  chmodSync(path, 0o600)
  return saver
}
