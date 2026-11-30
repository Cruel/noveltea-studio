import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { DatabaseOptions } from '../src/db/kysely-connection'
import { withDisposablePostgres } from '../src/db/disposable-postgres'
import { StudioStore } from '../src/db/studio-store'
import { openCurrentTestDatabase, seedGitConnections } from './current-schema-fixture'
import { GitHosting } from '../src/lib/git-hosting.server'
import { RepositoryCatalog } from '../src/lib/repository-catalog.server'
import type { GitHostingProvider } from '../src/lib/git-hosting.server'

async function registrationTest(options: DatabaseOptions) {
  const db = await openCurrentTestDatabase(options)
  try {
    const store = new StudioStore(db.shared)
    for (const id of ['alice', 'bob']) {
      await store.ensureUser({ id, name: id, email: id + '@test.invalid', role: 'author' })
      await seedGitConnections(db.db, id)
    }
    let fullName = 'org/original'
    let defaultBranch = 'main'
    let available = true
    const provider = { kind: 'github', getRepository: async () => available ? { id: '10', fullName, defaultBranch } : null,
      listRepositories: async () => [{ id: '10', fullName, defaultBranch }],
      pinStoryTree: async () => { throw new Error('unexpected discovery') }, scanStoryTree: async () => { throw new Error('unexpected discovery') }, browseStoryTree: async () => { throw new Error('unexpected browsing') }, cloneURL: () => { throw new Error('Catalog must not access Git') } } as unknown as GitHostingProvider
    const hosting = new GitHosting({ github: provider }, async () => 'fixture')
    const catalog = new RepositoryCatalog(store, hosting)
    const [first, duplicate] = await Promise.all([
      catalog.register('alice', 'github', '10', 'alice-github'),
      catalog.register('alice', 'github', '10', 'alice-github'),
    ])
    assert.equal(first.id, duplicate.id)
    const other = await catalog.register('bob', 'github', '10', 'bob-github')
    assert.notEqual(first.id, other.id)
    assert.deepEqual((await catalog.list('alice', false)).map(r => r.id), [first.id])
    await assert.rejects(catalog.refresh('bob', first.id), e => e instanceof Response && e.status === 404)
    fullName = 'another/renamed'; defaultBranch = 'trunk'
    const refreshed = await catalog.refresh('alice', first.id)
    assert.equal(refreshed.remoteFullName, fullName)
    assert.equal(refreshed.defaultBranch, defaultBranch)
    assert.equal(refreshed.id, first.id)
    await store.setCatalogArchive('alice', 'repository', first.id, true)
    available = false
    // No provider access for archived registrations, including direct discovery RPCs.
    assert.equal((await catalog.refresh('alice', first.id)).remoteFullName, fullName)
    assert.equal(await catalog.storyDiscovery('alice', first.id), null)
    assert.equal((await catalog.browseStories('alice', first.id, 'a'.repeat(40), '', 1)).status, 'denied')
    await store.setCatalogArchive('alice', 'repository', first.id, false)
    await assert.rejects(catalog.refresh('alice', first.id), e => e instanceof Response && e.status === 404)
    assert.equal((await catalog.list('alice', false))[0]?.remoteFullName, fullName)
  } finally { await db.shared.close() }
}

async function discoveryTest(options: DatabaseOptions) {
  const { randomBytes } = await import('node:crypto')
  const { GitConnectionService } = await import('../src/lib/git-connections.server')
  const db = await openCurrentTestDatabase(options)
  try {
    const store = new StudioStore(db.shared)
    await store.ensureUser({ id: 'alice', name: 'Alice', email: 'alice@test.invalid', role: 'author' })
    const connections = new GitConnectionService(db.shared, randomBytes(32), async () => { throw new Error('unexpected refresh') })
    const grant = (accessToken: string) => ({ accessToken, refreshToken: null, scope: null, tokenType: 'bearer', accessExpiresAt: null, refreshExpiresAt: null })
    const a = await connections.authorizeIndependent('alice', 'github', { id: '1', name: 'Work' }, grant('work'))
    const b = await connections.authorizeIndependent('alice', 'github', { id: '2', name: 'Personal' }, grant('personal'))
    await connections.authorizeIndependent('alice', 'gitlab', { id: '3', name: 'Lab' }, grant('lab'))
    const repo = { id: '10', fullName: 'org/repo', defaultBranch: 'main' }
    const provider: GitHostingProvider = { kind: 'github', listRepositories: async () => [repo], getRepository: async () => repo,
      pinStoryTree: async () => { throw new Error('unexpected discovery') }, scanStoryTree: async () => { throw new Error('unexpected discovery') }, browseStoryTree: async () => { throw new Error('unexpected browsing') }, cloneURL: () => { throw new Error('unexpected clone') }, findDraftReview: async () => null, createDraftReview: async () => { throw new Error('unexpected review') } }
    const hosting = new GitHosting({ github: provider, gitlab: { ...provider, kind: 'gitlab', listRepositories: async () => { throw new Error('secret-provider-error') } } },
      async () => { throw new Error('unexpected fallback') }, connections, store)
    const catalog = new RepositoryCatalog(store, hosting)
    const discovery = await catalog.discover('alice', await connections.list('alice'))
    assert.equal(discovery.candidates.length, 1)
    assert.deepEqual(new Set(discovery.candidates[0]!.connections.map(c => c.id)), new Set([a.id, b.id]))
    assert.equal(discovery.warnings.length, 1)
    assert.doesNotMatch(JSON.stringify(discovery), /secret-provider-error/)
    const registered = await catalog.register('alice', 'github', repo.id, a.id)
    await assert.rejects(catalog.register('alice', 'github', repo.id, b.id), /Rebind/)
    await connections.disconnect('alice', a.id)
    await assert.rejects(catalog.refresh('alice', registered.id))
    assert.equal((await catalog.list('alice', false))[0]!.connectionState, 'disconnected')
    await connections.rebind('alice', registered.id, b.id, () => provider)
    const updated = await catalog.refresh('alice', registered.id)
    assert.equal(updated.id, registered.id)
    assert.equal(updated.connectionId, b.id)
    assert.equal((await catalog.discover('alice', await connections.list('alice'))).candidates[0]!.registeredId, registered.id)
  } finally { await db.shared.close() }
}

const pgURL = process.env.NT_TEST_PG_URL ?? process.env.DATABASE_URL
for (const [name, run] of [
  ['catalog registration is owner scoped, deduplicates stable identities, and refreshes without cloning', registrationTest],
  ['discovery isolates connection failures, deduplicates identities and requires explicit verified rebinding', discoveryTest],
] as const) {
  test(name + ' (SQLite)', () => run({ backend: 'sqlite', path: ':memory:' }))
  test(name + ' (Postgres)', { skip: !pgURL }, () => withDisposablePostgres(pgURL!, run))
}

test('GitHub installation and repository pagination and GitLab project pagination exclude denied projects', async t => {
  const { GitHubHostingProvider, GitLabHostingProvider } = await import('../src/lib/git-hosting.server')
  const seen: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = new URL(String(input))
    const page = Number(url.searchParams.get('page'))
    seen.push(url.pathname + ':' + page)
    const gh = (id: number, push = true) => ({ id, full_name: 'org/repo-' + id, default_branch: 'main', permissions: { push } })
    if (url.pathname === '/user/installations') {
      const installation = { id: page, permissions: { contents: 'write', pull_requests: 'write' } }
      return Response.json({ total_count: 101, installations: [installation] })
    }
    if (url.pathname === '/user/installations/1/repositories') return Response.json({ total_count: 101, repositories: [gh(page), gh(99, false)] })
    if (url.pathname === '/user/installations/2/repositories') return Response.json({ total_count: 1, repositories: [gh(3)] })
    if (url.pathname === '/projects') {
      const project = { id: page, path_with_namespace: 'group/project-' + page, default_branch: page === 1 ? 'main' : null, permissions: { project_access: { access_level: 30 } } }
      return Response.json([project, { ...project, id: 99, archived: true }], { headers: { 'x-next-page': page === 1 ? '2' : '' } })
    }
    throw new Error('unexpected request')
  })
  const github = new GitHubHostingProvider({ apiURL: 'https://fixture.invalid' })
  const gitlab = new GitLabHostingProvider({ apiURL: 'https://fixture.invalid' })
  assert.deepEqual((await github.listRepositories('test')).map(r => r.id), ['1', '2', '3'])
  assert.deepEqual((await gitlab.listRepositories('test')).map(r => [r.id, r.defaultBranch]), [['1', 'main'], ['2', '']])
  assert.deepEqual(seen, ['/user/installations:1', '/user/installations/1/repositories:1', '/user/installations/1/repositories:2',
    '/user/installations:2', '/user/installations/2/repositories:1', '/projects:1', '/projects:2'])
})
