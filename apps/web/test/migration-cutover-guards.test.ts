import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { openSchemaConnection, type DatabaseOptions, type WriteGuard } from '../src/db/kysely-connection'
import { withDisposablePostgres } from '../src/db/disposable-postgres'

async function verify(options: DatabaseOptions) {
  const first = openSchemaConnection(options)
  const second = openSchemaConnection(options)
  try {
    for (const kind of ['repository', 'connection'] as const) {
      const guard: WriteGuard = { kind, ownerId: 'owner-a', id: 'resource' }
      let entered = false
      let release!: () => void
      let acquired!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      const locked = new Promise<void>(resolve => { acquired = resolve })
      const one = first.shared.withWriteTransaction([guard], async () => { acquired(); await gate })
      await locked
      const two = second.shared.withWriteTransaction([guard], async () => { entered = true })
      try {
        await delay(40)
        assert.equal(entered, false, kind + ' must serialize without relying on row locks')
        if (options.backend === 'postgres') {
          // Distinct owner guard with the same resource ID must not contend.
          const other = openSchemaConnection(options)
          try { await other.shared.withWriteTransaction([{ ...guard, ownerId: 'owner-b' }], async () => {}) }
          finally { await other.shared.close() }
        }
      } finally { release(); await Promise.all([one, two]) }
      assert.equal(entered, true)
    }
  } finally { await second.shared.close(); await first.shared.close() }
}
test('SQLite serializes new Repository and Connection guards across connections', async () => {
  const root = await mkdtemp(join(tmpdir(), 'studio-cutover-guards-'))
  try { await verify({ backend: 'sqlite', path: join(root, 'db.sqlite') }) }
  finally { await rm(root, { recursive: true, force: true }) }
})
const url = process.env.NT_TEST_PG_URL
test('PostgreSQL serializes new guards and isolates different owners', { skip: !url }, () => withDisposablePostgres(url!, verify))
