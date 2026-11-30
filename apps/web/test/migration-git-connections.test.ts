import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'kysely'
import { Migrator } from 'kysely/migration'
import { openSchemaConnection, type DatabaseOptions } from '../src/db/kysely-connection'
import { migrateDatabase } from '../src/db/migrations'
import { migrations } from '../src/db/migrations/registry'
import { gitConnectionsMigration } from '../src/db/migrations/0004_git_connections'
import { withDisposablePostgres } from '../src/db/disposable-postgres'

const now = '2026-11-30T00:00:00.000Z'
async function upgrade(options: DatabaseOptions) {
  const { db, shared } = openSchemaConnection<any>(options)
  try {
    await migrateDatabase(db, '0003_multi_user')
    for (const id of ['owner-a', 'owner-b']) {
      await db.insertInto('users').values({ id, email: id + '@example.invalid', name: id,
        role: 'admin', createdAt: now, updatedAt: now }).execute()
    }
    await db.insertInto('accounts').values([
      { id: 'a', userId: 'owner-a', providerId: 'github', accountId: '42', accessToken: 'opaque-a',
        createdAt: now, updatedAt: now },
      { id: 'b', userId: 'owner-b', providerId: 'github', accountId: '43', accessToken: 'opaque-b',
        accessTokenExpiresAt: '2026-11-01T00:00:00.000Z', createdAt: now, updatedAt: now },
      { id: 'c', userId: 'owner-a', providerId: 'gitlab', accountId: '42', accessToken: 'opaque-c',
        accessTokenExpiresAt: '2026-11-01T00:00:00.000Z', refreshToken: 'opaque-refresh', createdAt: now, updatedAt: now },
      { id: 'd', userId: 'owner-a', providerId: 'credential', accountId: 'owner-a', createdAt: now, updatedAt: now },
      { id: 'e', userId: 'owner-b', providerId: 'gitlab', accountId: '43', createdAt: now, updatedAt: now },
    ]).execute()
    const before = await db.selectFrom('accounts').selectAll().orderBy('id').execute()
    const migrator = new Migrator({ db, provider: { async getMigrations() {
      return { ...migrations, '0004_git_connections': gitConnectionsMigration(now, options.backend) }
    } } })
    const result = await migrator.migrateToLatest()
    if (result.error) throw result.error
    const rows = await db.selectFrom('gitConnections').selectAll().orderBy('loginAccountId').execute()
    assert.deepEqual(rows.map(r => [r.loginAccountId, r.state]), [
      ['a', 'connected'], ['b', 'reauthorize'], ['c', 'connected'], ['e', 'reauthorize'],
    ])
    assert.equal(rows[0]!.id, '8bcded0d-6774-56bb-a580-a0916b014594')
    for (const row of rows) {
      assert.equal(row.authorizationSource, 'login')
      assert.equal(row.ciphertext, null)
      assert.equal(row.accessExpiresAt, null)
      assert.equal(row.refreshExpiresAt, null)
      assert.equal(row.revision, 0)
    }
    assert.deepEqual(await db.selectFrom('accounts').selectAll().orderBy('id').execute(), before)
    await assert.rejects(db.updateTable('gitConnections').set({ ownerId: 'owner-b' }).where('loginAccountId', '=', 'a').execute())
    await assert.rejects(db.updateTable('gitConnections').set({ provider: 'gitlab' }).where('loginAccountId', '=', 'a').execute())
    await assert.rejects(db.updateTable('gitConnections').set({ ciphertext: 'copied' }).where('loginAccountId', '=', 'a').execute())
    await assert.rejects(db.deleteFrom('accounts').where('id', '=', 'a').execute())
    await assert.rejects(db.updateTable('gitConnections').set({ revision: -1 }).where('loginAccountId', '=', 'a').execute())
    const independent = { id: 'new', ownerId: 'owner-a', provider: 'github', providerAccountId: '99',
      authorizationSource: 'independent', state: 'connected', createdAt: now, updatedAt: now }
    await assert.rejects(db.insertInto('gitConnections').values(independent).execute())
    await db.insertInto('gitConnections').values({ ...independent, ciphertext: 'encrypted' }).execute()
    await assert.rejects(db.updateTable('gitConnections').set({ state: 'disconnected' }).where('id', '=', 'new').execute())
    await assert.rejects(db.updateTable('gitConnections').set({ refreshLeaseId: 'lease' }).where('id', '=', 'new').execute())
    await db.updateTable('gitConnections').set({ state: 'disconnected', ciphertext: null }).where('id', '=', 'new').execute()
    const down = await migrator.migrateTo('0003_multi_user')
    assert.ok(down.error, '0004 is forward-only')
    assert.equal((await sql<{ count: number | string }>`select count(*) as count from git_connections`.execute(db)).rows[0]!.count.toString(), '5')
  } finally { await shared.close() }
}
test('SQLite backfills login-backed Git connections without copying credentials', () => upgrade({ backend: 'sqlite', path: ':memory:' }))
const url = process.env.NT_TEST_PG_URL
test('Postgres backfills login-backed Git connections without copying credentials', { skip: !url }, () => withDisposablePostgres(url!, upgrade))
