import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { DatabaseOptions } from '../src/db/kysely-connection'
import { withDisposablePostgres } from '../src/db/disposable-postgres'
import { GitHubHostingProvider, GitLabHostingProvider, GitHosting } from '../src/lib/git-hosting.server'
import { RepositoryCatalog } from '../src/lib/repository-catalog.server'
import { StudioStore } from '../src/db/studio-store'
import { openCurrentTestDatabase, seedGitConnections } from './current-schema-fixture'

const sha = 'a'.repeat(40), tree = 'b'.repeat(40), blob = 'c'.repeat(40)
const paths = ['characters/a.md', 'nested/one/events/a.md', 'nested/one/facts/b.md', 'nested/two/creative-direction/a.md',
  'other/events/a.yaml', '../bad/events/a.md', 'nested/.git/events/a.md', 'README.md']
const entries = paths.map(path => ({ path, type: 'blob', mode: '100644', sha: blob, id: blob }))

async function catalogDiscovery(t: TestContext, options: DatabaseOptions) {
  const db = await openCurrentTestDatabase(options)
  try {
    const store = new StudioStore(db.shared)
    await store.ensureUser({ id: 'alice', name: 'Alice', email: 'alice@test.invalid', role: 'author' })
    await seedGitConnections(db.db, 'alice')
    const seen: string[] = []
    t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
      const url = new URL(String(input))
      seen.push(url.pathname + url.search)
      if (url.pathname === '/repositories/10') return Response.json({ id: 10, full_name: 'org/repo', default_branch: 'main', permissions: { push: true } })
      if (url.pathname === '/repos/org/repo/git/ref/heads/main') return Response.json({ ref: 'refs/heads/main', object: { type: 'commit', sha } })
      if (url.pathname === '/repos/org/repo/git/commits/' + sha) return Response.json({ sha, tree: { sha: tree } })
      if (url.pathname === '/repos/org/repo/git/trees/' + tree && url.search === '?recursive=1')
        return Response.json({ sha: tree, truncated: false, tree: entries })
      assert.fail('Unexpected provider request: ' + url)
    })
    const provider = new GitHubHostingProvider({ apiURL: 'https://fixture.invalid' })
    const catalog = new RepositoryCatalog(store, new GitHosting({ github: provider }, async () => 'fixture'))
    const repo = await catalog.register('alice', 'github', '10', 'alice-github')
    const result = await catalog.storyDiscovery('alice', repo.id)
    assert.ok(result)
    assert.equal(result.status, 'complete')
    assert.equal(result.commit, sha)
    assert.deepEqual(result.candidates.map(c => c.path), ['', 'nested/one', 'nested/two'])
    assert.equal(result.candidates[0]?.selection, null)
    assert.deepEqual(result.candidates[1]?.selection, { repositoryId: repo.id, commit: sha, branch: 'main', storySubdir: 'nested/one' })
    await catalog.storyDiscovery('alice', repo.id)
    assert.equal(seen.filter(p => p.includes('/git/trees/')).length, 1)
    assert.equal((await catalog.storyDiscovery('alice', repo.id, 'd'.repeat(40)))?.status, 'stale')
    await assert.rejects(catalog.storyDiscovery('bob', repo.id))
  } finally { await db.shared.close() }
}

test('GitHub truncation falls back to bounded direct trees and resumes at the pinned revision', async t => {
  const host = new GitHubHostingProvider({ apiURL: 'https://fixture.invalid' })
  const seen: string[] = []
  const treeId = (n: number) => n.toString(16).padStart(40, '0')
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = new URL(String(input))
    seen.push(url.pathname + url.search)
    if (url.pathname === '/repositories/10') return Response.json({ id: 10, full_name: 'org/repo', default_branch: 'main', permissions: { push: true } })
    if (url.pathname.endsWith('/git/ref/heads/main')) return Response.json({ ref: 'refs/heads/main', object: { type: 'commit', sha } })
    if (url.pathname.endsWith('/git/commits/' + sha)) return Response.json({ sha, tree: { sha: tree } })
    if (url.pathname.endsWith('/git/trees/' + tree)) {
      return url.search ? Response.json({ sha: tree, truncated: true, tree: [] }) :
        Response.json({ sha: tree, truncated: false, tree: Array.from({ length: 25 }, (_, i) => ({ path: 'story-' + i, type: 'tree', mode: '040000', sha: treeId(i + 1) })) })
    }
    if (url.pathname.includes('/git/trees/')) {
      const id = url.pathname.split('/').at(-1)!
      const n = parseInt(id, 16)
      if (n >= 1 && n <= 25) return Response.json({ sha: id, truncated: false, tree: [{ path: 'events', type: 'tree', mode: '040000', sha: treeId(n + 100) }] })
      if (n >= 101 && n <= 125) return Response.json({ sha: id, truncated: false, tree: [{ path: 'event.md', type: 'blob', mode: '100644', sha: blob }] })
    }
    assert.fail('Unexpected provider request: ' + url)
  })
  const hosting = new GitHosting({ github: host }, async () => 'fixture')
  let result = await hosting.discoverStories('alice', 'repo', 'github', '10', 'connection', 'v1')
  assert.equal(result.status, 'incomplete')
  assert.equal(result.canContinue, true)
  assert.equal(result.commit, sha)
  assert.ok(result.candidates.length > 0)
  assert.ok(seen.filter(p => p.includes('/git/trees/')).length <= 20)
  while (result.canContinue) result = await hosting.discoverStories('alice', 'repo', 'github', '10', 'connection', 'v1', sha)
  assert.equal(result.status, 'complete')
  assert.deepEqual(result.candidates.map(c => c.path), Array.from({ length: 25 }, (_, i) => 'story-' + i).sort())
  assert.equal(seen.filter(p => p.endsWith('?recursive=1')).length, 1)
})

test('GitLab recursively paginates pinned tree metadata, rejects stalled pages and distinguishes permissions and rate limits', async t => {
  let mode: 'good' | 'repeat' | 'rate' | 'denied' = 'good'
  let token = 'first'
  const seen: string[] = []
  const provider = new GitLabHostingProvider({ apiURL: 'https://fixture.invalid' })
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = new URL(String(input))
    seen.push(url.pathname + url.search)
    if (url.pathname === '/projects/10') return Response.json({ id: 10, path_with_namespace: 'group/repo', default_branch: 'main', permissions: { project_access: { access_level: 30 } } })
    if (url.pathname === '/projects/10/repository/branches/main') return Response.json({ name: 'main', commit: { id: sha } })
    if (url.pathname === '/projects/10/repository/tree') {
      assert.equal(url.searchParams.get('ref'), sha)
      assert.equal(url.searchParams.get('recursive'), 'true')
      if (mode === 'rate') return new Response('', { status: 429 })
      if (mode === 'denied') return new Response('', { status: 403 })
      const page = url.searchParams.get('page')
      if (page === '1') return Response.json(entries.slice(0, 2), { headers: { 'x-next-page': '2' } })
      if (page === '2') return Response.json(mode === 'repeat' ? entries.slice(0, 2) : entries.slice(2))
    }
    assert.fail('Unexpected provider request: ' + url)
  })
  const hosting = new GitHosting({ gitlab: provider }, async () => token)
  const discover = (owner = 'alice', connection = 'gitlab') => hosting.discoverStories(owner, 'repo', 'gitlab', '10', connection, 'v1')
  assert.deepEqual((await discover()).candidates.map(c => c.path), ['', 'nested/one', 'nested/two'])
  assert.equal(seen.filter(p => p.includes('/repository/tree')).length, 2)
  await discover()
  assert.equal(seen.filter(p => p.includes('/repository/tree')).length, 2)
  // Owner and connection changes must not reuse the metadata cache.
  await discover('bob')
  assert.equal(seen.filter(p => p.includes('/repository/tree')).length, 4)
  await discover('alice', 'other')
  assert.equal(seen.filter(p => p.includes('/repository/tree')).length, 6)
  token = 'second'; mode = 'repeat'
  assert.equal((await discover()).status, 'incomplete')
  token = 'third'; mode = 'rate'
  assert.equal((await discover()).status, 'rate-limited')
  token = 'fourth'; mode = 'denied'
  const denied = await discover()
  assert.equal(denied.status, 'denied')
  assert.deepEqual(denied.candidates, [])
})

test('optional directory browsing is pinned, validates paths and uses only direct tree metadata', async t => {
  const provider = new GitHubHostingProvider({ apiURL: 'https://fixture.invalid' })
  const child = 'd'.repeat(40)
  const seen: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = new URL(String(input))
    seen.push(url.pathname + url.search)
    if (url.pathname === '/repositories/10') return Response.json({ id: 10, full_name: 'org/repo', default_branch: 'main', permissions: { push: true } })
    if (url.pathname.endsWith('/git/ref/heads/main')) return Response.json({ ref: 'refs/heads/main', object: { type: 'commit', sha } })
    if (url.pathname.endsWith('/git/commits/' + sha)) return Response.json({ sha, tree: { sha: tree } })
    if (url.pathname.endsWith('/git/trees/' + tree) && !url.search)
      return Response.json({ sha: tree, truncated: false, tree: [{ path: 'nested', type: 'tree', mode: '040000', sha: child }, { path: 'README.md', type: 'blob', mode: '100644', sha: blob }] })
    if (url.pathname.endsWith('/git/trees/' + child) && !url.search)
      return Response.json({ sha: child, truncated: false, tree: [{ path: 'story', type: 'tree', mode: '040000', sha: blob }] })
    assert.fail('Unexpected provider request: ' + url)
  })
  const hosting = new GitHosting({ github: provider }, async () => 'fixture')
  const browse = (path: string, revision = sha) => hosting.browseStories('alice', 'github', '10', 'connection', revision, path, 1)
  assert.deepEqual((await browse('')).directories, ['nested'])
  assert.deepEqual((await browse('nested')).directories, ['nested/story'])
  assert.equal((await browse('nested', child)).status, 'stale')
  const before = seen.length
  await assert.rejects(browse('../nested'))
  assert.equal(seen.length, before)
})

async function authorizedDiscovery(t: TestContext, options: DatabaseOptions) {
  const { randomBytes } = await import('node:crypto')
  const { GitConnectionService } = await import('../src/lib/git-connections.server')
  const db = await openCurrentTestDatabase(options)
  try {
    const store = new StudioStore(db.shared)
    await store.ensureUser({ id: 'alice', name: 'Alice', email: 'alice@test.invalid', role: 'author' })
    const auth = new GitConnectionService(db.shared, randomBytes(32), async () => { throw new Error('unexpected refresh') })
    const grant = (accessToken: string) => ({ accessToken, refreshToken: null, scope: null, tokenType: 'bearer', accessExpiresAt: null, refreshExpiresAt: null })
    const a = await auth.authorizeIndependent('alice', 'github', { id: '1', name: 'Work' }, grant('work'))
    const b = await auth.authorizeIndependent('alice', 'github', { id: '2', name: 'Personal' }, grant('personal'))
    const treeTokens: string[] = []
    t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.pathname === '/repositories/10') return Response.json({ id: 10, full_name: 'org/repo', default_branch: 'main', permissions: { push: true } })
      if (url.pathname.endsWith('/git/ref/heads/main')) return Response.json({ ref: 'refs/heads/main', object: { type: 'commit', sha } })
      if (url.pathname.endsWith('/git/commits/' + sha)) return Response.json({ sha, tree: { sha: tree } })
      if (url.pathname.endsWith('/git/trees/' + tree)) {
        treeTokens.push(new Headers(init?.headers).get('Authorization')!)
        return Response.json({ sha: tree, truncated: false, tree: entries })
      }
      assert.fail('Unexpected provider request: ' + url)
    })
    const provider = new GitHubHostingProvider({ apiURL: 'https://fixture.invalid' })
    const catalog = new RepositoryCatalog(store, new GitHosting({ github: provider }, async () => { throw new Error('unexpected fallback') }, auth, store))
    const repo = await catalog.register('alice', 'github', '10', a.id)
    await catalog.storyDiscovery('alice', repo.id)
    await catalog.storyDiscovery('alice', repo.id)
    assert.deepEqual(treeTokens, ['Bearer work'])
    await auth.disconnect('alice', a.id)
    const revoked = await catalog.storyDiscovery('alice', repo.id)
    assert.equal(revoked?.status, 'denied')
    assert.deepEqual(revoked?.candidates, [])
    await auth.rebind('alice', repo.id, b.id, () => provider)
    assert.equal((await catalog.storyDiscovery('alice', repo.id))?.status, 'complete')
    assert.deepEqual(treeTokens, ['Bearer work', 'Bearer personal'])
  } finally { await db.shared.close() }
}

test('GitLab directory browsing uses nonrecursive pages at the pinned commit', async t => {
  const provider = new GitLabHostingProvider({ apiURL: 'https://fixture.invalid' })
  const queries: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = new URL(String(input))
    if (url.pathname === '/projects/10') return Response.json({ id: 10, path_with_namespace: 'group/repo', default_branch: 'main', permissions: { project_access: { access_level: 30 } } })
    if (url.pathname === '/projects/10/repository/branches/main') return Response.json({ name: 'main', commit: { id: sha } })
    if (url.pathname === '/projects/10/repository/tree') {
      assert.equal(url.searchParams.get('ref'), sha)
      assert.equal(url.searchParams.get('recursive'), 'false')
      assert.equal(url.searchParams.get('path'), 'nested')
      const page = url.searchParams.get('page')!
      queries.push(page)
      if (page === '1') return Response.json([{ path: 'nested/story-a', type: 'tree', mode: '040000', id: tree }], { headers: { 'x-next-page': '2' } })
      if (page === '2') return Response.json([{ path: 'nested/story-b', type: 'tree', mode: '040000', id: tree }])
    }
    assert.fail('Unexpected provider request: ' + url)
  })
  const hosting = new GitHosting({ gitlab: provider }, async () => 'fixture')
  const first = await hosting.browseStories('alice', 'gitlab', '10', 'connection', sha, 'nested', 1)
  assert.deepEqual(first.directories, ['nested/story-a'])
  assert.equal(first.nextPage, 2)
  const second = await hosting.browseStories('alice', 'gitlab', '10', 'connection', sha, 'nested', 2)
  assert.deepEqual(second.directories, ['nested/story-b'])
  assert.equal(second.status, 'complete')
  assert.deepEqual(queries, ['1', '2'])
})

const pgURL = process.env.NT_TEST_PG_URL ?? process.env.DATABASE_URL
for (const [name, run] of [
  ['repository discovery pins default branch and enumerates Markdown candidates without content or Git requests', catalogDiscovery],
  ['real Git authorization revocation and explicit rebind invalidate cached candidates', authorizedDiscovery],
] as const) {
  test(name + ' (SQLite)', t => run(t, { backend: 'sqlite', path: ':memory:' }))
  test(name + ' (Postgres)', { skip: !pgURL }, t => withDisposablePostgres(pgURL!, options => run(t, options)))
}
