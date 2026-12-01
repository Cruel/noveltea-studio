import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openCutoverSchemaForVerification } from '../src/db/migrations/cutover'
import { withDisposablePostgres } from '../src/db/disposable-postgres'
import { openSchemaConnection, type DatabaseOptions } from '../src/db/kysely-connection'
import type { StudioDb } from '../src/db/studio-db'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StudioStore } from '../src/db/studio-store'
import { WorkspaceNavigation } from '../src/db/workspace-navigation'

const now = '2026-11-30T00:00:00.000Z'
async function exercise(options: DatabaseOptions) {
  const { db, shared } = await openCutoverSchemaForVerification(options)
  const second = openSchemaConnection<StudioDb>(options)
  try {
    for (const ownerId of ['owner', 'other']) {
      await db.insertInto('users').values({ id: ownerId, email: ownerId+'@example.invalid', name: ownerId, role: 'author', createdAt: now, updatedAt: now }).execute()
      await db.insertInto('repositories').values({ id: ownerId+'-repo', ownerId, sourceKind: 'managed', createdAt: now, updatedAt: now }).execute()
      for (const id of [ownerId+'-story', ownerId+'-empty']) {
        await db.insertInto('stories').values({ id, ownerId, repositoryId: ownerId+'-repo', title: id, storySubdir: id, createdAt: now, updatedAt: now }).execute()
      }
    }
    for (const id of ['first', 'second', 'archived']) {
      await db.insertInto('threads').values({ id, ownerId: 'owner', storyId: 'owner-story', title: id, branchName: 'studio/'+id, worktreePath: '/worktrees/'+id, defaultMode: 'collaborative', roleOverridesJson: '{}', budgetOverridesJson: '{}', createdAt: now, updatedAt: now, archivedAt: id === 'archived' ? now : null }).execute()
    }
    const device1 = new WorkspaceNavigation(shared)
    const device2 = new WorkspaceNavigation(second.shared)
    const story = 'owner-story'
    assert.equal((await device1.resolve('owner', story, undefined, true))?.thread?.id, 'second')
    assert.equal((await device1.resolve('owner', 'owner-empty', undefined, true))?.thread, null)
    assert.equal(await device1.resolve('other', story, 'first', true), null)
    assert.equal(await device1.resolve('owner', 'owner-empty', 'first', true), null)
    assert.equal(await device1.resolve('owner', story, 'missing', true), null)
    assert.equal((await device1.resolve('owner', story, 'archived', true))?.thread?.effectivelyArchived, true)
    assert.equal((await device1.resolve('owner', story, 'first', true))?.thread?.lastAccessedAt, null)
    await Promise.all([
      device1.recordAccess('owner', story, 'first', true, '2026-11-30T01:00:00.000Z'),
      device2.recordAccess('owner', story, 'first', true, now),
    ])
    const aborted = new AbortController()
    aborted.abort()
    await assert.rejects(device2.recordAccess('owner', story, 'second', true, now, aborted.signal), { name: 'AbortError' })
    assert.equal((await device2.resolve('owner', story, 'second', true))?.thread?.lastAccessedAt, null)
    assert.equal((await device2.resolve('owner', story, undefined, true))?.thread?.id, 'first')
    assert.equal((await device2.resolve('owner', story, 'first', true))?.thread?.lastAccessedAt, '2026-11-30T01:00:00.000Z')
    assert.equal((await db.selectFrom('threads').select('updatedAt').where('id', '=', 'first').executeTakeFirstOrThrow()).updatedAt, now)
    assert.equal(await device2.recordAccess('other', story, 'second', true, now), false)
    assert.equal(await device2.recordAccess('owner', 'owner-empty', 'second', true, now), false)
    const store = new StudioStore(shared)
    await assert.rejects(store.setCatalogArchive('other', 'repository', 'owner-repo', true))
    await store.setCatalogArchive('owner', 'repository', 'owner-repo', true)
    assert.equal((await device2.catalog('owner', true, true)).stories.length, 2)
    assert.equal((await store.getThread('owner', 'archived')).archivedAt, now)
    await assert.rejects(store.createThread('owner', { id: 'blocked', storyId: story, title: 'Blocked', branchName: 'studio/blocked', worktreePath: '/worktrees/blocked' }))
    assert.equal((await device2.resolve('owner', story, undefined, true))?.thread, null)
    assert.equal((await device2.resolve('owner', story, 'first', true))?.thread?.effectivelyArchived, true)
    assert.equal((await device2.catalog('owner', true)).stories.length, 0)
    assert.equal((await device2.listStories('owner', true)).length, 0)
    assert.equal((await device2.listStories('owner', true, true)).length, 2)
    assert.ok((await device2.listStories('other', true, true)).every(s => !s.id.startsWith('owner-')))
    await store.setCatalogArchive('owner', 'thread', 'archived', false)
    assert.equal((await device2.resolve('owner', story, 'archived', true))?.thread?.effectivelyArchived, true)
    await store.setCatalogArchive('owner', 'thread', 'archived', true)
    await store.setCatalogArchive('owner', 'story', story, true)
    await store.setCatalogArchive('owner', 'repository', 'owner-repo', false)
    assert.equal((await device2.resolve('owner', story, 'first', true))?.thread?.effectivelyArchived, true)
    assert.equal((await store.getThread('owner', 'first')).archivedAt, null)
    await store.setCatalogArchive('owner', 'story', story, false)
    assert.equal((await device2.resolve('owner', story, 'archived', true))?.thread?.effectivelyArchived, true)
    await store.setCatalogArchive('owner', 'thread', 'archived', false)
    assert.equal((await device2.resolve('owner', story, 'archived', true))?.thread?.effectivelyArchived, false)
  } finally { await second.shared.close(); await shared.close() }
}

test('current-schema workspace navigation: owner isolation, durable recency and effective archive (SQLite)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-navigation-'))
  try { await exercise({ backend: 'sqlite', path: join(dir, 'studio.sqlite') }) }
  finally { await rm(dir, { recursive: true, force: true }) }
})
const url = process.env.NT_TEST_PG_URL ?? process.env.DATABASE_URL
test('current-schema workspace navigation: owner isolation, durable recency and effective archive (PostgreSQL)', { skip: !url }, () => withDisposablePostgres(url!, exercise))
