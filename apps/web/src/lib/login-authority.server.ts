import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { Client } from 'pg'
import type { DatabaseOptions } from '../db/kysely-connection'
import { withMaintenanceLocks } from '../db/maintenance/admission'
import { StudioClientError } from './session.server'

const busy = () => new StudioClientError(503, 'Login authorization is busy. Retry shortly.')
const memoryLocks = new Set<string>()

/** Better Auth owns its token rotation. Serialize its account-mutating calls
 * even when a callback does not yet identify the owner. The lock is deliberately
 * database-wide, held outside replayable write transactions, and released by
 * the OS/database if a web process dies. No extra persistent schema. */
export class LoginAuthority {
  constructor(private readonly options: DatabaseOptions) {}
  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.options.backend === 'sqlite') {
      if (this.options.path === ':memory:') {
        const key = ':memory:'
        if (memoryLocks.has(key)) throw busy()
        memoryLocks.add(key)
        try { return await work() } finally { memoryLocks.delete(key) }
      }
      let acquired = false
      try {
        return await withMaintenanceLocks([realpathSync(this.options.path) + '.login.lock'], async () => {
          acquired = true
          return work()
        })
      } catch (e) { if (!acquired) throw busy(); throw e }
    }
    // Independent connection: the actual Better Auth requests use their own
    // pool. A session lock is not a transaction and cannot replay OAuth calls.
    const client = new Client({ ...this.options.connection, connectionTimeoutMillis: 5000 })
    let acquired = false
    client.on('error', () => {})
    try {
      await client.connect()
      const { rows } = await client.query<{ scope: string }>('select current_database() || \'/\' || current_schema() as scope')
      const scope = rows[0]?.scope
      if (!scope) throw busy()
      const key = createHash('sha256').update('noveltea:login-authority:v1:' + scope).digest().readBigInt64BE().toString()
      acquired = (await client.query<{ locked: boolean }>('select pg_try_advisory_lock($1::bigint) as locked', [key])).rows[0]?.locked === true
      if (!acquired) throw busy()
      return await work()
    } catch (e) { if (!acquired) throw busy(); throw e }
    finally { await client.end().catch(() => {}) }
  }
}
