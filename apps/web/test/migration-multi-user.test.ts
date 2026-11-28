import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'kysely'
import { openSchemaConnection, type DatabaseOptions } from '../src/db/kysely-connection'
import { migrateDatabase } from '../src/db/migrations'
import { withDisposablePostgres } from '../src/db/disposable-postgres'

async function upgrade(options: DatabaseOptions) {
  const { db, shared } = openSchemaConnection(options)
  const now = '2026-11-01T00:00:00.000Z'
  try {
    await migrateDatabase(db, '0002_steering_delivery')
    await sql`insert into users (id, email, name, role, created_at, updated_at)
      values ('local-admin', 'admin@local.invalid', 'Admin', 'admin', ${now}, ${now})`.execute(db)
    await sql`insert into owner_settings (owner_id, role_profiles_json, default_budget_json, updated_at)
      values ('local-admin', '{}', '{}', ${now})`.execute(db)
    await sql`insert into stories (id, owner_id, title, source_kind, repo_path, story_subdir, created_at, updated_at)
      values ('story', 'local-admin', 'Story', 'local', '/repo', '', ${now}, ${now})`.execute(db)
    await sql`insert into threads (id, story_id, owner_id, title, branch_name, worktree_path, default_mode, role_overrides_json, budget_overrides_json, created_at, updated_at)
      values ('thread', 'story', 'local-admin', 'Thread', 'studio/thread', '/worktree', 'collaborative', '{}', '{}', ${now}, ${now})`.execute(db)
    await sql`insert into thread_messages (id, thread_id, owner_id, kind, body, created_at)
      values ('message', 'thread', 'local-admin', 'system_notice', 'Preserve me', ${now})`.execute(db)
    await sql`insert into thread_steering (id, thread_id, owner_id, message, status, created_at)
      values ('steering', 'thread', 'local-admin', 'Preserve me', 'pending', ${now})`.execute(db)
    await migrateDatabase(db)
    assert.equal((await db.selectFrom('stories').selectAll().executeTakeFirstOrThrow()).sourceKind, 'local')
    assert.equal((await db.selectFrom('threads').selectAll().executeTakeFirstOrThrow()).id, 'thread')
    assert.equal((await db.selectFrom('threadMessages').selectAll().executeTakeFirstOrThrow()).body, 'Preserve me')
    assert.equal((await db.selectFrom('threadSteering').selectAll().executeTakeFirstOrThrow()).message, 'Preserve me')
    assert.equal((await db.selectFrom('ownerSettings').selectAll().executeTakeFirstOrThrow()).ownerId, 'local-admin')
    await db.updateTable('stories').set({ sourceKind: 'github' }).execute()
    await db.updateTable('stories').set({ sourceKind: 'gitlab' }).execute()
    await assert.rejects(db.updateTable('stories').set({ sourceKind: 'invalid' }).execute())
    await db.deleteFrom('stories').where('id', '=', 'story').execute()
    assert.deepEqual(await db.selectFrom('threads').selectAll().execute(), [])
    assert.deepEqual(await db.selectFrom('threadMessages').selectAll().execute(), [])
    assert.deepEqual(await db.selectFrom('threadSteering').selectAll().execute(), [])
  } finally { await shared.close() }
}

test('SQLite upgrades populated Milestone 1 database without cascades', () => upgrade({ backend: 'sqlite', path: ':memory:' }))
const url = process.env.NT_TEST_PG_URL ?? process.env.DATABASE_URL
test('Postgres upgrades populated Milestone 1 database without cascades', { skip: !url }, () => withDisposablePostgres(url!, upgrade))
