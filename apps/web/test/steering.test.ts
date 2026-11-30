import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openCurrentTestDatabase as openMigratedDatabase } from './current-schema-fixture'
import { StudioStore } from '../src/db/studio-store'
import { KyselySteeringStore } from '../src/db/steering-store'
import { withDisposablePostgres } from '../src/db/disposable-postgres'
import type { DatabaseOptions } from '../src/db/kysely-connection'

async function conformance(options: DatabaseOptions) {
  const { shared } = await openMigratedDatabase(options)
  try {
    const store = new StudioStore(shared)
    const key = { ownerId: 'owner', threadId: 'thread' }
    await store.ensureUser({ id: key.ownerId, email: 'owner@test.invalid', name: 'Owner', role: 'admin' })
    await store.createStory(key.ownerId, { id: 'story', title: 'Story', sourceKind: 'managed', repoPath: '/repo', storySubdir: '' })
    await store.createThread(key.ownerId, { id: key.threadId, storyId: 'story', title: 'Thread', branchName: 'studio/thread', worktreePath: '/worktree' })
    const queue = new KyselySteeringStore(shared)
    const first = await queue.enqueue({ ...key, message: 'First' })
    assert.deepEqual(await queue.drainPending(key, 'lost'), [{ ...first, status: 'delivered' }])
    const second = await queue.enqueue({ ...key, message: 'Second' })
    await assert.rejects(queue.drainPending(key, 'overlap'))
    await queue.settleDelivery(key, null)
    assert.deepEqual((await queue.listPending(key)).map(s => s.id), [first.id, second.id])
    const batch = await queue.drainPending(key, 'saved')
    await queue.requeue(key, [batch[1]!])
    await queue.settleDelivery(key, 'saved')
    await queue.settleDelivery(key, null)
    assert.deepEqual(await queue.listPending(key), [second])
    assert.deepEqual(await queue.listPending({ ...key, ownerId: 'other' }), [])
  } finally { await shared.close() }
}
test('SQLite Steering delivery recovery', () => conformance({ backend: 'sqlite', path: ':memory:' }))
const url = process.env.NT_TEST_PG_URL ?? process.env.DATABASE_URL
test('Postgres Steering delivery recovery', { skip: !url }, () => withDisposablePostgres(url!, conformance))
