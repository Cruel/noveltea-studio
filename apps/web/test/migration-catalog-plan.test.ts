import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openSchemaConnection, type DatabaseOptions } from '../src/db/kysely-connection'
import { migrateDatabase } from '../src/db/migrations'
import { withDisposablePostgres } from '../src/db/disposable-postgres'
import { createCatalogPlan, manifestDigest, canonicalManifestJson, type CatalogEvidence } from '../src/db/migrations/catalog-plan'
import { migrateCutoverDatabase } from '../src/db/migrations/cutover'

const now = '2026-11-30T00:00:00.000Z'
async function verify(options: DatabaseOptions) {
  const { db, shared } = openSchemaConnection<any>(options)
  try {
    await migrateDatabase(db, '0003_multi_user')
    await db.insertInto('users').values(['a', 'b'].map(id => ({ id, email: id + '@example.invalid',
      name: id, role: 'admin', createdAt: now, updatedAt: now }))).execute()
    await db.insertInto('accounts').values([
      { id: 'a1', userId: 'a', providerId: 'github', accountId: '10', accessToken: 'opaque-1' },
      { id: 'a2', userId: 'a', providerId: 'github', accountId: '20', accessToken: 'opaque-2' },
      { id: 'b1', userId: 'b', providerId: 'github', accountId: '30', accessToken: null },
    ].map(row => ({ ...row, createdAt: now, updatedAt: now }))).execute()
    const remote = { ownerId: 'a', title: 'Story', sourceKind: 'github', remoteRepoId: '9',
      remoteFullName: 'org/old', defaultBranch: 'main', createdAt: now, updatedAt: now }
    const local = { ownerId: 'a', title: 'Local', sourceKind: 'local', remoteRepoId: null,
      remoteFullName: null, defaultBranch: null, createdAt: now, updatedAt: now }
    await db.insertInto('stories').values([
      { ...remote, id: 'a-s1', repoPath: '/old/a-s1', storySubdir: 'one' },
      { ...remote, id: 'a-s2', repoPath: '/old/a-s2', storySubdir: 'two', remoteFullName: 'org/new', defaultBranch: 'release' },
      { ...remote, id: 'b-s1', ownerId: 'b', repoPath: '/old/b-s1', storySubdir: 'one' },
      { ...local, id: 'l1', repoPath: '/local/repo', storySubdir: 'local-one' },
      { ...local, id: 'l2', repoPath: '/local/repo', storySubdir: 'local-two' },
      { ...local, id: 'm1', sourceKind: 'managed', repoPath: '/managed/m1', storySubdir: '.' },
    ]).execute()
    await db.insertInto('threads').values([
      { id: 't1', storyId: 'a-s1', ownerId: 'a', branchName: 'studio/t1', worktreePath: '/old/t1' },
      { id: 't2', storyId: 'a-s2', ownerId: 'a', branchName: 'studio/t2', worktreePath: '/old/t2' },
      { id: 't3', storyId: 'l1', ownerId: 'a', branchName: 'studio/t3', worktreePath: '/old/t3' },
    ].map(t => ({ ...t, title: 'Thread', defaultMode: 'collaborative', roleOverridesJson: '{}', budgetOverridesJson: '{}',
      baseSha: 'a'.repeat(40), createdAt: now, updatedAt: now }))).execute()
    const evidence: CatalogEvidence = {
      stories: [
        ...['a-s1', 'a-s2', 'b-s1'].map((id, i) => ({ id, sourceRepoPath: '/old/' + id,
          canonicalRoot: '/old/' + id, canonicalCommonDir: '/old/' + id + '/.git', storySubdir: i === 1 ? 'two' : 'one' })),
        ...['l1', 'l2'].map((id, i) => ({ id, sourceRepoPath: '/local/repo', canonicalRoot: '/local/repo',
          canonicalCommonDir: '/local/repo/.git', storySubdir: i === 0 ? 'local-one' : 'local-two' })),
        { id: 'm1', sourceRepoPath: '/managed/m1', canonicalRoot: '/managed/m1', canonicalCommonDir: '/managed/m1/.git', storySubdir: '' },
      ],
      threads: [
        { id: 't1', sourceWorktreePath: '/old/t1', worktreePath: '/new/t1', verifiedTarget: null },
        { id: 't2', sourceWorktreePath: '/old/t2', worktreePath: '/new/t2', verifiedTarget: 'release' },
        { id: 't3', sourceWorktreePath: '/old/t3', worktreePath: '/new/t3', verifiedTarget: null },
      ],
      selectedAccounts: [],
    }
    const plan = (e = evidence) => createCatalogPlan(db, { generationId: 'gen', observedAt: now, evidence: e })
    const ambiguous = await plan()
    assert.deepEqual(ambiguous.storyMappings.filter(s => s.id.startsWith('a-s')).map(s => [s.id, s.remoteFullName, s.defaultBranch]),
      [['a-s1', 'org/old', 'main'], ['a-s2', 'org/new', 'release']])
    assert.equal(ambiguous.storyMappings.find(s => s.id === 'a-s1')!.repositoryId,
      ambiguous.storyMappings.find(s => s.id === 'a-s2')!.repositoryId)
    assert.deepEqual(ambiguous.threadTargets.map(t => [t.id, t.originalDefaultBranch, t.publicationTargetState]),
      [['t1', 'main', 'unresolved'], ['t2', 'release', 'pinned'], ['t3', null, null]])
    assert.ok(ambiguous.issues.some(i => i.reason === 'ambiguous login binding'))
    assert.ok(ambiguous.issues.some(i => i.reason === 'missing login grant'))
    assert.ok(ambiguous.issues.some(i => i.reason === 'conflicting remoteFullName'))
    assert.ok(ambiguous.issues.some(i => i.reason === 'conflicting defaultBranch'))
    assert.ok(ambiguous.issues.some(i => i.id === 't1' && i.reason === 'unresolved Publication target'))
    const alias = structuredClone(evidence)
    alias.stories.find(s => s.id === 'a-s2')!.canonicalCommonDir = '/old/a-s1/.git'
    await assert.rejects(plan(alias), /storage alias/)
    const overlap = structuredClone(evidence)
    overlap.stories.find(s => s.id === 'a-s2')!.storySubdir = 'one/nested'
    await db.updateTable('stories').set({ storySubdir: 'one/nested' }).where('id', '=', 'a-s2').execute()
    await assert.rejects(plan(overlap), /overlapping Story/)
    await db.updateTable('stories').set({ storySubdir: 'two' }).where('id', '=', 'a-s2').execute()
    const conflict = structuredClone(evidence)
    conflict.selectedAccounts.push({ ownerId: 'a', provider: 'github', remoteRepoId: '9', loginAccountId: 'b1' })
    await assert.rejects(plan(conflict), /contradictory historical account/)
    const chosen = structuredClone(evidence)
    chosen.selectedAccounts.push({ ownerId: 'a', provider: 'github', remoteRepoId: '9', loginAccountId: 'a2' })
    const catalog = await plan(chosen)
    const manifest = { version: 1 as const, catalog, inventory: { fixture: 'test' } }
    const tampered = structuredClone(manifest)
    tampered.catalog.storyMappings[0]!.repositoryId = 'wrong'
    await assert.rejects(migrateCutoverDatabase(db, options.backend, tampered, manifestDigest(tampered)), /manifest no longer matches/)
    await migrateCutoverDatabase(db, options.backend, manifest, manifestDigest(manifest))
    const repos = await db.selectFrom('repositories').selectAll().execute()
    assert.equal(repos.length, 4)
    const a = repos.find(r => r.ownerId === 'a' && r.sourceKind === 'remote')!
    const b = repos.find(r => r.ownerId === 'b')!
    assert.notEqual(a.id, b.id)
    assert.equal(a.remoteFullName, null); assert.equal(a.defaultBranch, null)
    assert.equal(a.bindingState, 'bound'); assert.equal(b.bindingState, 'unresolved')
    const selected = await db.selectFrom('gitConnections').selectAll().where('id', '=', a.connectionId).executeTakeFirstOrThrow()
    assert.equal(selected.loginAccountId, 'a2')
    const threads = await db.selectFrom('threads').selectAll().orderBy('id').execute()
    assert.deepEqual(threads.map(t => [t.publicationTargetState, t.publicationTargetBranch]), [
      ['unresolved', null], ['pinned', 'release'], [null, null],
    ])
    await assert.rejects(db.updateTable('repositories').set({ connectionId: a.connectionId, bindingState: 'bound' }).where('id', '=', b.id).execute())
    await assert.rejects(db.updateTable('stories').set({ repositoryId: a.id }).where('id', '=', 'b-s1').execute())
  } finally { await shared.close() }
}
test('SQLite catalog plan isolates owners, reports unresolved evidence and rejects overlap/alias', () => verify({ backend: 'sqlite', path: ':memory:' }))
const url = process.env.NT_TEST_PG_URL
test('PostgreSQL catalog plan isolates owners, reports unresolved evidence and rejects overlap/alias', { skip: !url }, () => withDisposablePostgres(url!, verify))

test('canonical manifests reject non-JSON values rather than silently collapsing evidence', () => {
  assert.equal(canonicalManifestJson({ z: 1, a: ['x', null] }), '{"a":["x",null],"z":1}')
  for (const value of [undefined, NaN, Infinity, new Date(), [undefined], Array(1), { missing: undefined }])
    assert.throws(() => manifestDigest(value), /non-JSON/)
})
