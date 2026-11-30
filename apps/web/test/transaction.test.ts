import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { openCurrentTestDatabase as openMigratedDatabase } from './current-schema-fixture'
import { openKyselyDatabase, type DatabaseOptions } from '../src/db/kysely-connection'
import { withDisposablePostgres } from '../src/db/disposable-postgres'
import { StudioStore } from '../src/db/studio-store'
import { requireUser } from '../src/lib/session.server'

async function transactionConformance(options: DatabaseOptions) {
  const first = await openMigratedDatabase(options)
  const second = openKyselyDatabase<import('../src/db/studio-db').StudioDb>(options)
  try {
    const user = await requireUser(new StudioStore(first.shared))
    const guards = [{ kind: 'owner' as const, id: user.id, ownerId: user.id }]
    let entered = false
    let release!: () => void
    let locked!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const acquired = new Promise<void>(resolve => { locked = resolve })
    const one = first.shared.withWriteTransaction(guards, async tx => {
      await tx.updateTable('ownerSettings').set({ defaultBudgetJson: '{"count":1}' }).where('ownerId', '=', user.id).execute()
      locked()
      await gate
    })
    await acquired
    const two = second.withWriteTransaction(guards, async tx => {
      entered = true
      const current = await tx.selectFrom('ownerSettings').select('defaultBudgetJson').where('ownerId', '=', user.id).executeTakeFirstOrThrow()
      assert.deepEqual(JSON.parse(current.defaultBudgetJson), { count: 1 })
      await tx.updateTable('ownerSettings').set({ defaultBudgetJson: '{"count":2}' }).where('ownerId', '=', user.id).execute()
    })
    try { await delay(40); assert.equal(entered, false) }
    finally { release(); await Promise.all([one, two]) }
    await assert.rejects(first.shared.withWriteTransaction(guards, async tx => {
      await tx.updateTable('ownerSettings').set({ defaultBudgetJson: '{"count":3}' }).where('ownerId', '=', user.id).execute()
      throw new Error('rollback')
    }), /rollback/)
    assert.deepEqual(JSON.parse((await new StudioStore(second).getSettings(user.id)).defaultBudgetJson), { count: 2 })
  } finally {
    await second.close()
    await first.shared.close()
  }
}
test('SQLite transactions serialize across connections and roll back', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'studio-tx-'))
  try { await transactionConformance({ backend: 'sqlite', path: join(directory, 'db.sqlite') }) }
  finally { await rm(directory, { recursive: true, force: true }) }
})
const url = process.env.NT_TEST_PG_URL ?? process.env.DATABASE_URL
test('PostgreSQL transactions serialize across connections and roll back', { skip: !url }, () => withDisposablePostgres(url!, transactionConformance))
