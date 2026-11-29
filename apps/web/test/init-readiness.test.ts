import assert from 'node:assert/strict'
import { test } from 'node:test'
import { access, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'kysely'
import { openSchemaConnection, type DatabaseOptions } from '../src/db/kysely-connection'
import { assertDatabaseReady, migrateDatabase, openRuntimeDatabase } from '../src/db/migrations'
import { assertCheckpointerReady, initializeCheckpointer, openCheckpointer } from '../src/lib/checkpointer.server'
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite'
import { withDisposablePostgres } from '../src/db/disposable-postgres'

async function migrationReadiness(options: DatabaseOptions) {
  const connection = openSchemaConnection(options)
  try {
    await assert.rejects(assertDatabaseReady(connection.db))
    await migrateDatabase(connection.db, '0002_steering_delivery')
    await assert.rejects(assertDatabaseReady(connection.db))
    await migrateDatabase(connection.db)
    await assertDatabaseReady(connection.db)
    await sql`insert into kysely_migration (name,timestamp) values ('unknown_future_migration','2026-01-01T00:00:00Z')`.execute(connection.db)
    await assert.rejects(assertDatabaseReady(connection.db))
  } finally { await connection.shared.close() }
}
test('Init-managed migration readiness accepts exact migration history, never repairs missing or newer history (SQLite)',
  () => migrationReadiness({ backend: 'sqlite', path: ':memory:' }))
const pg = process.env.NT_TEST_PG_URL ?? process.env.DATABASE_URL
test('Init-managed migration readiness rejects missing and unknown migrations (Postgres)', { skip: !pg },
  () => withDisposablePostgres(pg!, migrationReadiness))

test('Init initializes the SQLite checkpointer and managed runtime rejects a missing schema', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-checkpoint-init-'))
  const options: DatabaseOptions = { backend: 'sqlite', path: join(dir, 'studio.sqlite') }
  try {
    await assert.rejects(assertCheckpointerReady(options, dir))
    await assert.rejects(openCheckpointer(options, dir, true))
    await initializeCheckpointer(options, dir)
    await assertCheckpointerReady(options, dir)
    await initializeCheckpointer(options, dir)
    const saver = await openCheckpointer(options, dir, true) as SqliteSaver
    try {
      assert.equal(await saver.getTuple({ configurable: { thread_id: 'nonexistent' } }), undefined)
      saver.db.exec('drop table writes')
    } finally { saver.db.close() }
    await assert.rejects(openCheckpointer(options, dir, true))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('Init-managed SQLite runtime refuses an absent application database without creating one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-app-init-'))
  const path = join(dir, 'absent', 'studio.sqlite')
  try {
    await assert.rejects(openRuntimeDatabase({ backend: 'sqlite', path }, true))
    await assert.rejects(access(path), { code: 'ENOENT' })
  } finally { await rm(dir, { recursive: true, force: true }) }
})
