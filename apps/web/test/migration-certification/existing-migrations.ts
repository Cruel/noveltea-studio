import assert from 'node:assert/strict'
import { mkdir, writeFile, rename, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { openSchemaConnection } from '../../src/db/kysely-connection'
import { symmetricEncrypt, symmetricDecrypt } from 'better-auth/crypto'
import { seal, unseal } from '../../src/lib/pi-credential-store.server'
import { assertDatabaseReady, migrateDatabase } from '../../src/db/migrations'
import { withDisposableState, type Backend, type DisposableState } from './disposable-state'
import { certify, stages, type Stage } from './harness'
import { databaseManifest, schemaManifest, checkpointManifest, git, gitManifest, withSaver } from './manifest'

const now = '2026-11-01T00:00:00.000Z'
const dates = { createdAt: now, updatedAt: now }
const authKey = 'synthetic-certification-secret-not-for-runtime'
const fixtureKey = Buffer.alloc(32, 42)
const checkpointId = '00000000-0000-4000-8000-000000000001'
const config = { configurable: { thread_id: 'thread-a', checkpoint_ns: '', checkpoint_id: checkpointId } }

async function seedHistorical(state: DisposableState) {
  // Historical shapes belong here rather than the current runtime or generated types.
  const { db, shared } = openSchemaConnection<any>(state.options)
  try {
    await migrateDatabase(db, '0002_steering_delivery')
    await db.insertInto('users').values({ id: 'a', email: 'a@example.invalid', name: 'A', role: 'admin', ...dates }).execute()
    await db.insertInto('stories').values({ id: 'local', ownerId: 'a', title: 'Local', sourceKind: 'local',
      repoPath: '/synthetic/local', storySubdir: '', ...dates }).execute()
    await db.insertInto('threads').values({ id: 'thread-old', storyId: 'local', ownerId: 'a', title: 'Old',
      branchName: 'studio/old', worktreePath: '/synthetic/thread', defaultMode: 'collaborative',
      roleOverridesJson: '{}', budgetOverridesJson: '{}', ...dates }).execute()
    await db.insertInto('threadMessages').values({ id: 'message-old', threadId: 'thread-old', ownerId: 'a',
      kind: 'author_prompt', body: 'Preserve old prompt', createdAt: now }).execute()
    await db.insertInto('threadSteering').values({ id: 'steering-old', threadId: 'thread-old', ownerId: 'a',
      message: 'Preserve old steering', status: 'pending', createdAt: now }).execute()
    await db.insertInto('ownerSettings').values({ ownerId: 'a', roleProfilesJson: '{}', defaultBudgetJson: '{}', updatedAt: now }).execute()
    await assert.rejects(assertDatabaseReady(db))
  } finally { await shared.close() }
}

async function historicalScenario(state: DisposableState, fresh: Awaited<ReturnType<typeof schemaManifest>>) {
  await seedHistorical(state)
  const capture = async () => ({ rows: await databaseManifest(state), schema: await schemaManifest(state) })
  await certify({
    capture, backup: state.backup, restore: state.restore, discard: state.discard,
    preflight: async () => {}, stage: async () => {}, activate: async () => {},
    migrate: () => state.migrate(false),
    async verify({ rows: before }, { rows: after, schema }) {
      assert.deepEqual(after.kysely_migration?.map(row => row.name).sort(), ['0001_initial', '0002_steering_delivery', '0003_multi_user'])
      for (const row of before.kysely_migration!) assert.ok(after.kysely_migration!.some(actual => actual.name === row.name && actual.timestamp === row.timestamp))
      assert.deepEqual(schema, fresh)
      for (const [table, rows] of Object.entries(before)) {
        if (table === 'kysely_migration') continue
        assert.equal(after[table]?.length, rows.length, table)
        for (const row of rows) {
          const actual = after[table]!.find(candidate => Object.entries(row).every(([key, value]) => candidate[key] === value))
          assert.ok(actual, 'Historical row changed in ' + table)
        }
      }
      const { db, shared } = openSchemaConnection(state.options)
      try { await assertDatabaseReady(db) } finally { await shared.close() }
    },
  }, { stage: 'migrate', when: 'after' })
}

async function seedCurrent(state: DisposableState) {
  await state.migrate(true)
  const repo = join(state.git, 'repository')
  const worktree = join(state.git, 'worktree-a')
  await mkdir(repo)
  git(repo, 'init', '-b', 'main')
  git(repo, 'config', 'user.name', 'Certification')
  git(repo, 'config', 'user.email', 'cert@example.invalid')
  for (const id of ['story', 'remote-other', 'local', 'managed']) {
    const dir = join(repo, id)
    await mkdir(dir)
    await writeFile(join(dir, 'story.md'), 'Original\n')
  }
  git(repo, 'add', '.'); git(repo, 'commit', '-m', 'baseline')
  const base = git(repo, 'rev-parse', 'HEAD')
  // Legacy layout: one independent cache per Story, even when provider IDs match.
  const sources = new Map([['remote-a', repo]])
  for (const id of ['remote-b', 'remote-other', 'local', 'managed']) {
    const source = join(state.git, 'repository-' + id)
    git(state.git, 'clone', '--no-hardlinks', repo, source)
    sources.set(id, source)
  }
  git(repo, 'worktree', 'add', '-b', 'studio/thread-a', worktree, base)
  await writeFile(join(worktree, 'story', 'story.md'), 'Private revision\n')
  git(worktree, 'commit', '-am', 'private revision')
  const head = git(worktree, 'rev-parse', 'HEAD')
  git(repo, 'update-ref', 'refs/studio/checkpoints/thread-a', head)
  await writeFile(join(worktree, 'story', 'story.md'), 'Staged\n')
  git(worktree, 'add', 'story/story.md')
  await writeFile(join(worktree, 'story', 'story.md'), 'Unstaged\n')
  await writeFile(join(worktree, 'story', 'draft.md'), 'Untracked\n')
  const { db, shared } = openSchemaConnection(state.options)
  try {
    for (const owner of ['a', 'b']) {
      await db.insertInto('users').values({ id: owner, email: owner + '@example.invalid', name: owner, role: 'admin', ...dates }).execute()
      await db.insertInto('ownerSettings').values({ ownerId: owner, roleProfilesJson: '{"planning":"fixture"}', defaultBudgetJson: '{}', updatedAt: now }).execute()
      await db.insertInto('accounts').values({ id: 'account-' + owner, userId: owner, accountId: 'provider-' + owner,
        providerId: 'github', accessToken: await symmetricEncrypt({ key: authKey, data: 'synthetic-access-' + owner }),
        refreshToken: await symmetricEncrypt({ key: authKey, data: 'synthetic-refresh-' + owner }), ...dates }).execute()
      await db.insertInto('piCredentials').values({ ownerId: owner, provider: 'fixture', ciphertext: seal(owner, 'fixture', { type: 'api_key', key: 'synthetic-key-' + owner }, fixtureKey), revision: 2, updatedAt: now }).execute()
    }
    for (const [id, ownerId, sourceKind] of [['remote-a', 'a', 'github'], ['remote-b', 'b', 'github'],
      ['remote-other', 'a', 'gitlab'], ['local', 'a', 'local'], ['managed', 'b', 'managed']] as const) {
      const remote = sourceKind === 'github' || sourceKind === 'gitlab'
      await db.insertInto('stories').values({ id, ownerId, sourceKind, title: id, repoPath: sources.get(id)!,
        storySubdir: id === 'remote-a' || id === 'remote-b' ? 'story' : id, remoteRepoId: remote ? 'shared-provider-id' : null, remoteFullName: remote ? 'fixture/repo' : null,
        defaultBranch: remote ? 'main' : null, ...dates }).execute()
    }
    for (const ownerId of ['a', 'b']) {
      const threadId = 'thread-' + ownerId
      const path = ownerId === 'a' ? worktree : join(state.git, 'worktree-b')
      if (ownerId === 'b') git(sources.get('remote-b')!, 'worktree', 'add', '-b', 'studio/thread-b', path, base)
      await db.insertInto('threads').values({ id: threadId, ownerId, storyId: 'remote-' + ownerId, title: threadId,
        branchName: 'studio/' + threadId, worktreePath: path, baseSha: base, defaultMode: 'collaborative',
        roleOverridesJson: '{}', budgetOverridesJson: '{}', archivedAt: ownerId === 'b' ? now : null, ...dates }).execute()
      await db.insertInto('threadMessages').values({ id: 'message-' + ownerId, ownerId, threadId, kind: 'author_prompt',
        body: 'Interrupted request', commitSha: ownerId === 'a' ? head : base, createdAt: now }).execute()
      await db.insertInto('threadSteering').values({ id: 'steering-' + ownerId, ownerId, threadId, status: 'pending',
        message: 'Continue', createdAt: now }).execute()
      await db.insertInto('publications').values({ id: 'pub-' + ownerId, ownerId, threadId, provider: 'github',
        remoteBranch: 'draft/' + ownerId, targetBranch: 'main', headSha: ownerId === 'a' ? head : base,
        phase: ownerId === 'a' ? 'pending' : 'linked', number: ownerId === 'b' ? 12 : null,
        url: ownerId === 'b' ? 'https://example.invalid/pull/12' : null, ...dates }).execute()
    }
  } finally { await shared.close() }
  await withSaver(state, async saver => {
    const saved = await saver.put(config, { v: 1, id: checkpointId, ts: now,
      channel_values: { state: { commitSha: head, interrupted: true } }, channel_versions: { state: 1 },
      versions_seen: {} }, { source: 'loop', step: 1, parents: {} }, { state: 1 })
    await saver.putWrites(saved, [['state', { pending: true }]], 'fixture-task', 'fixture/path')
    const archivedId = '00000000-0000-4000-8000-000000000002'
    const archived = await saver.put({ configurable: { thread_id: 'thread-b', checkpoint_ns: '' } },
      { v: 1, id: archivedId, ts: now, channel_values: { state: { commitSha: base } },
        channel_versions: { state: 1 }, versions_seen: {} }, { source: 'loop', step: 1, parents: {} }, { state: 1 })
    await saver.putWrites(archived, [['state', { archived: true }]], 'archived-task', 'archive/path')
  })
  return { repo, worktree, head, sources }
}

async function coordinatedScenario(state: DisposableState, fault?: { stage: Stage; when: 'before' | 'after' }) {
  const { repo, worktree, head, sources } = await seedCurrent(state)
  const capture = async () => ({
    database: await databaseManifest(state),
    schema: await schemaManifest(state),
    checkpointStorage: await checkpointManifest(state),
    git: await gitManifest(repo, worktree),
    archivedGit: await gitManifest(sources.get('remote-b')!, join(state.git, 'worktree-b')),
    otherGit: await Promise.all(['remote-other', 'local', 'managed'].map(id => gitManifest(sources.get(id)!, sources.get(id)!))),
    checkpoint: await withSaver(state, saver => saver.getTuple(config)),
  })
  const original = await capture()
  assert.equal(original.git.head, head)
  assert.equal(original.checkpoint?.checkpoint.id, checkpointId)
  assert.ok(original.checkpoint?.pendingWrites?.length)
  // Exercise actual migration/verification entry points; the only converter
  // here is a synthetic, logically neutral staged replacement. On the first
  // selected attempt also corrupt all three stores to prove recovery.
  const probe = join(worktree, 'story', 'draft.md')
  const staged = join(state.data, 'staged-probe')
  let corrupt = fault?.stage === 'migrate' && fault.when === 'after'
  await certify({
    capture, backup: state.backup, restore: state.restore, discard: state.discard,
    preflight: async () => { git(repo, 'fsck', '--full') },
    stage: async () => { await writeFile(staged, await readFile(probe)) },
    async migrate() {
      await state.migrate(true)
      if (corrupt) {
        corrupt = false
        const { db, shared } = openSchemaConnection(state.options)
        try { await db.deleteFrom('threadMessages').where('id', '=', 'message-a').execute() }
        finally { await shared.close() }
        await withSaver(state, saver => saver.deleteThread('thread-a'))
        git(repo, 'update-ref', '-d', 'refs/studio/checkpoints/thread-a')
        await writeFile(probe, 'Interrupted conversion corruption\n')
      }
    },
    activate: async () => {
      await rename(staged, probe)
    },
    async verify(before, after) {
      assert.deepEqual(after, before)
      git(repo, 'fsck', '--full')
      const { db, shared } = openSchemaConnection(state.options)
      try {
        for (const row of await db.selectFrom('accounts').selectAll().execute()) {
          assert.equal(await symmetricDecrypt({ key: authKey, data: row.accessToken! }), 'synthetic-access-' + row.userId)
          assert.equal(await symmetricDecrypt({ key: authKey, data: row.refreshToken! }), 'synthetic-refresh-' + row.userId)
        }
        for (const row of await db.selectFrom('piCredentials').selectAll().execute()) {
          assert.deepEqual(unseal(row.ownerId, row.provider, row.ciphertext, fixtureKey),
            { type: 'api_key', key: 'synthetic-key-' + row.ownerId })
        }
      } finally { await shared.close() }
    },
  }, fault)
  assert.deepEqual(await capture(), original)
}

export async function certifyExistingMigrations(backend: Backend, url?: string) {
  const fresh = await withDisposableState(backend, url, async state => {
    await state.migrate(false)
    return schemaManifest(state)
  })
  await withDisposableState(backend, url, state => historicalScenario(state, fresh))
  // Exercise every coordinator boundary on a fresh, populated disposable state.
  for (const stage of stages) {
    for (const when of ['before', 'after'] as const) {
      await withDisposableState(backend, url, state => coordinatedScenario(state, { stage, when }))
    }
  }
}
