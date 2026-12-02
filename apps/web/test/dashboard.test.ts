import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openCutoverSchemaForVerification } from '../src/db/migrations/cutover'
import { withDisposablePostgres } from '../src/db/disposable-postgres'
import type { DatabaseOptions } from '../src/db/kysely-connection'
import { StudioStore } from '../src/db/studio-store'

const date = (n: number) => new Date(Date.UTC(2026, 10, 30, 0, n)).toISOString()
async function exercise(options: DatabaseOptions) {
  const { db, shared } = await openCutoverSchemaForVerification(options)
  try {
    const store = new StudioStore(shared)
    for (const ownerId of ['owner', 'other']) {
      await store.ensureUser({ id: ownerId, email: ownerId+'@example.invalid', name: ownerId, role: 'author' })
      for (const sourceKind of ['managed', 'local', 'remote'] as const) {
        const id = ownerId+'-'+sourceKind
        await db.insertInto('repositories').values({ id, ownerId, sourceKind, createdAt: date(0), updatedAt: date(0),
          ...(sourceKind === 'local' ? { localRepoPath: '/local/'+id, localCommonDir: '/local/'+id+'/.git' } : {}),
          ...(sourceKind === 'remote' ? { provider: 'github', remoteRepoId: '123', remoteFullName: 'org/repo', bindingState: 'unresolved' } : {}) }).execute()
        await db.insertInto('stories').values({ id, ownerId, repositoryId: id, title: id, storySubdir: 'story', createdAt: date(0), updatedAt: date(0) }).execute()
        for (const suffix of ['pending', 'done', 'archived', 'accessed']) {
          const threadId = id+'-'+suffix
          await db.insertInto('threads').values({ id: threadId, ownerId, storyId: id, title: threadId, branchName: 'studio/'+threadId, worktreePath: '/worktrees/'+threadId,
            defaultMode: 'collaborative', roleOverridesJson: '{}', budgetOverridesJson: '{}', createdAt: date(0), updatedAt: date(1),
            archivedAt: suffix === 'archived' ? date(2) : null, lastAccessedAt: suffix === 'accessed' ? date(2) : null,
            ...(sourceKind === 'remote' ? { publicationTargetState: 'unresolved' } : {}) }).execute()
          if (suffix !== 'accessed') await db.insertInto('threadMessages').values({ id: threadId, ownerId, threadId, kind: 'turn_summary',
            body: suffix === 'done' ? 'Turn completed · abcdef' : 'Turn paused', payloadJson: JSON.stringify({ status: suffix === 'done' ? 'completed' : 'paused' }), createdAt: date(5) }).execute()
        }
      }
    }
    await db.insertInto('publications').values({ id: 'publication', ownerId: 'owner', threadId: 'owner-remote-done', provider: 'github',
      targetBranch: 'main', remoteBranch: 'studio/test', headSha: 'a'.repeat(40), phase: 'linked', createdAt: date(4), updatedAt: date(6) }).execute()
    await db.insertInto('threadMessages').values({ id: 'earlier-ask', ownerId: 'owner', threadId: 'owner-managed-done', kind: 'author_prompt',
      body: 'An earlier question', createdAt: date(3) }).execute()
    const result = await store.dashboard.read('owner', false)
    assert.deepEqual((await store.dashboard.activityCandidates('owner', false, [])).map(t => t.id).sort(), ['owner-managed-pending', 'owner-remote-pending'])
    assert.deepEqual((await store.dashboard.activityCandidates('owner', false, ['owner-managed-done', 'other-managed-pending'])).map(t => t.id).sort(), ['owner-managed-done', 'owner-managed-pending', 'owner-remote-pending'])
    assert.equal(await store.dashboard.activityThread('owner', false, 'other-managed-pending'), undefined)
    assert.equal(await store.dashboard.activityThread('owner', false, 'owner-local-pending'), undefined)
    assert.equal(await store.dashboard.activityThread('owner', false, 'owner-managed-archived'), undefined)
    assert.deepEqual(result.candidates.map(t => t.id).sort(), ['owner-managed-pending', 'owner-remote-pending'])
    assert.deepEqual(result.recent.slice(0, 2).map(t => t.id).sort(), ['owner-managed-accessed', 'owner-remote-accessed'])
    assert.equal(result.recent.find(t => t.id === 'owner-managed-pending')?.lastAccessedAt, null)
    assert.equal(result.activity.find(t => t.id === 'owner-managed-pending')?.lastActivityAt, date(5))
    assert.equal(result.activity[0]?.id, 'owner-remote-done')
    assert.equal(result.activity[0]?.lastActivityAt, date(6))
    assert.equal(result.activity[0]?.publicationPhase, 'linked')
    assert.equal(result.repositories.find(r => r.id === 'owner-remote')?.connectionState, null)
    assert.ok(result.recent.every(t => !t.id.includes('other') && !t.id.includes('local') && !t.id.includes('archived')))
    await db.updateTable('repositories').set({ archivedAt: date(6) }).where('id', '=', 'owner-remote').execute()
    const archived = await store.dashboard.read('owner', true)
    assert.ok(!archived.candidates.some(t => t.storyId === 'owner-remote'))
    assert.ok(!archived.stories.some(s => s.id === 'owner-remote' || s.effectivelyArchived))
    assert.ok(!archived.repositories.some(r => r.id === 'owner-remote' || r.archivedAt))
    for (let i = 0; i < 50; i++) {
      const id = 'extra-'+i
      await db.insertInto('threads').values({ id, ownerId: 'owner', storyId: 'owner-managed', title: id, branchName: 'studio/'+id, worktreePath: '/worktrees/'+id,
        defaultMode: 'collaborative', roleOverridesJson: '{}', budgetOverridesJson: '{}', createdAt: date(0), updatedAt: date(1) }).execute()
      await db.insertInto('threadMessages').values({ id, ownerId: 'owner', threadId: id, kind: 'author_prompt', body: 'Start', createdAt: date(7) }).execute()
    }
    const bounded = await store.dashboard.read('owner', true)
    assert.equal(bounded.candidates.length, 40)
    assert.equal(bounded.moreCandidates, true)
    const all = await store.dashboard.activityCandidates('owner', true, [])
    assert.equal(all.length, 52)
    assert.ok(all.some(t => t.id === 'owner-managed-pending'))
    assert.equal(await store.dashboard.activityThread('owner', true, 'owner-remote-pending'), undefined)
    assert.equal(bounded.recent.length, 12)
    assert.equal(bounded.activity.length, 12)
  } finally { await shared.close() }
}

test('Dashboard durable summaries are bounded, owner scoped and separate access from activity (SQLite)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-dashboard-'))
  try { await exercise({ backend: 'sqlite', path: join(dir, 'studio.sqlite') }) }
  finally { await rm(dir, { recursive: true, force: true }) }
})
const url = process.env.NT_TEST_PG_URL ?? process.env.DATABASE_URL
test('Dashboard durable summaries (PostgreSQL)', { skip: !url }, () => withDisposablePostgres(url!, exercise))
