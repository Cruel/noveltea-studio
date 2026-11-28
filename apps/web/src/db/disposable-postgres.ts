import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import type { DatabaseOptions } from './kysely-connection'

/** Tests and parity checks never migrate or clear the application's live schema. */
export async function withDisposablePostgres<T>(url: string, run: (options: DatabaseOptions) => Promise<T>): Promise<T> {
  const schema = 'studio_test_' + randomUUID().replaceAll('-', '')
  const pool = new Pool({ connectionString: url, connectionTimeoutMillis: 5000 })
  try {
    await pool.query('CREATE SCHEMA "' + schema + '"')
    try {
      // Explicit search_path overrides any options in the original URL.
      const connection = new URL(url)
      connection.searchParams.delete('options')
      return await run({ backend: 'postgres', connection: { connectionString: connection.toString(), options: '-c search_path=' + schema } })
    } finally {
      await pool.query('DROP SCHEMA "' + schema + '" CASCADE')
    }
  } finally {
    await pool.end()
  }
}
