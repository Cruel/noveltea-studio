import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openCurrentTestDatabase as openMigratedDatabase } from './current-schema-fixture'
import { StudioStore } from '../src/db/studio-store'
import { withDisposablePostgres } from '../src/db/disposable-postgres'
import type { DatabaseOptions } from '../src/db/kysely-connection'
import { requireUser } from '../src/lib/session.server'

async function conformance(options: DatabaseOptions) {
  const connection = await openMigratedDatabase(options)
  try {
    const store = new StudioStore(connection.shared)
    const admin = await requireUser(store)
    assert.deepEqual(await requireUser(store), admin)
    assert.equal(admin.id, 'local-admin')
    const other = await store.ensureUser({ id: 'other', email: 'other@local.invalid', name: 'Other', role: 'author' })
    const story = await store.createStory(admin.id, { id: 'story-1', title: 'Story', sourceKind: 'managed', repoPath: '/repo', storySubdir: '' })
    const thread = await store.createThread(admin.id, { id: 'thread-1', storyId: story.id, title: 'First', branchName: 'studio/thread-1', worktreePath: '/worktree' })
    assert.deepEqual(await store.listStories(other.id), [])
    await assert.rejects(store.getThread(other.id, thread.id))
    await assert.rejects(store.createThread(other.id, { id: 'thread-2', storyId: story.id, title: 'Invalid', branchName: 'studio/thread-2', worktreePath: '/other' }))
    await assert.rejects(store.renameThread(other.id, thread.id, 'Stolen'))
    await assert.rejects(store.archiveThread(other.id, thread.id))
    await assert.rejects(store.deleteThread(other.id, thread.id))
    await assert.rejects(store.appendMessage(other.id, { id: 'bad-message', threadId: thread.id, kind: 'system_notice', body: 'wrong owner', payloadJson: null, commitSha: null }))
    await assert.rejects(store.enqueueSteering(other.id, { id: 'bad-steering', threadId: thread.id, message: 'wrong owner' }))
    await store.setSettings(admin.id, { author: 'local' }, { maxTokens: 100 })
    assert.deepEqual(JSON.parse((await store.getSettings(admin.id)).defaultBudgetJson), { maxTokens: 100 })
    assert.deepEqual(JSON.parse((await store.getSettings(other.id)).defaultBudgetJson), {})
    await store.appendMessage(admin.id, { id: 'message', threadId: thread.id, kind: 'system_notice', body: 'hello', payloadJson: null, commitSha: null })
    await store.enqueueSteering(admin.id, { id: 'steering', threadId: thread.id, message: 'later' })
    assert.equal((await store.listMessages(admin.id, thread.id))[0]?.body, 'hello')
    assert.equal((await store.listSteering(admin.id, thread.id))[0]?.status, 'pending')
    assert.deepEqual(await store.listMessages(other.id, thread.id), [])
    assert.deepEqual(await store.listSteering(other.id, thread.id), [])
    await store.renameThread(admin.id, thread.id, 'Second')
    assert.equal((await store.getThread(admin.id, thread.id)).title, 'Second')
    await store.archiveThread(admin.id, thread.id)
    assert.deepEqual(await store.listThreads(admin.id, story.id), [])
    assert.ok((await store.getThread(admin.id, thread.id)).archivedAt)
    await store.deleteThread(admin.id, thread.id)
    await assert.rejects(store.getThread(admin.id, thread.id))
    assert.deepEqual(await store.listMessages(admin.id, thread.id), [])
    assert.deepEqual(await store.listSteering(admin.id, thread.id), [])
  } finally {
    await connection.shared.close()
  }
}

test('SQLite store conformance', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-store-'))
  try { await conformance({ backend: 'sqlite', path: join(dir, 'studio.sqlite') }) }
  finally { await rm(dir, { recursive: true, force: true }) }
})

const url = process.env.NT_TEST_PG_URL ?? process.env.DATABASE_URL
test('PostgreSQL store conformance', { skip: !url }, () => withDisposablePostgres(url!, conformance))
