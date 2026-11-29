import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, rm, writeFile, readFile, stat, symlink, readdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { openMigratedDatabase } from '../src/db/migrations'
import { StudioStore } from '../src/db/studio-store'
import { StoryRepoManager } from '../src/lib/story-repo.server'
import { GitHosting, GitHubHostingProvider, GitLabHostingProvider, repositoryToken } from '../src/lib/git-hosting.server'
import type { StudioAuth } from '../src/lib/auth.server'
import { EmbeddedTurnService } from '../src/lib/embedded-turn-service.server'
import { SettingsService } from '../src/lib/settings.server'
import { KyselySteeringStore } from '../src/db/steering-store'
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite'
import { PublicationService } from '../src/lib/publication.server'
import { threadPublicationResponse } from '../src/lib/publication-http.server'
import { diskBytes } from '../src/lib/remote-cache.server'
import { PiVault } from '../src/lib/pi-credentials.server'
import { workerFixture } from './worker-fixture'
import type { GitProvider } from '../src/lib/auth-config'

const git = async (cwd: string, ...args: string[]) => (await promisify(execFile)('git', args, { cwd })).stdout.trim()
const commit = async (cwd: string) => {
  await git(cwd, 'add', '.')
  await git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@local.invalid', 'commit', '-m', 'Change')
  return git(cwd, 'rev-parse', 'HEAD')
}
const status = (code: number) => (error: unknown) => error instanceof Response && error.status === code

async function fixture(httpGit = false) {
  const dir = await mkdtemp(join(tmpdir(), 'studio-remote-'))
  const origin = join(dir, 'origin')
  const source = join(dir, 'source')
  const workspace = join(dir, 'workspace')
  await mkdir(join(origin, 'org'), { recursive: true })
  await mkdir(join(source, 'story'), { recursive: true })
  await git(source, 'init', '-b', 'main')
  await writeFile(join(source, 'story', 'record.md'), 'initial')
  const firstSha = await commit(source)
  const bare = join(origin, 'org', 'repo.git')
  await git(origin, 'clone', '--bare', source, bare)
  if (httpGit) await git(bare, 'config', 'http.receivepack', 'true')
  const token = 'sensitive-token-test'
  const requests: string[] = []
  const gitAuth: string[] = []
  let denyGit = false
  const reviews = new Map<string, { number: number; branch: string; target: string; open: boolean; draft: boolean; merged?: boolean }>()
  let createCount = 0
  let loseCreateResponse = false
  let pauseLookup: (() => Promise<void>) | undefined
  const server = createServer((req, res) => {
    requests.push(req.url!)
    if (req.url!.startsWith('/git/')) {
      const url = new URL(req.url!, 'http://localhost')
      const auth = req.headers.authorization ?? ''
      if (denyGit || !['x-access-token', 'oauth2'].some(user => auth === 'Basic ' + Buffer.from(user + ':' + token).toString('base64'))) {
        res.writeHead(401); res.end('provider-private-token=' + token); return
      }
      gitAuth.push(Buffer.from(auth.slice(6), 'base64').toString().split(':')[0]!)
      const child = spawn('git', ['http-backend'], { env: { PATH: process.env.PATH, GIT_PROJECT_ROOT: origin,
        GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: url.pathname.slice(4), QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method, CONTENT_TYPE: req.headers['content-type'], CONTENT_LENGTH: req.headers['content-length'],
        HTTP_GIT_PROTOCOL: String(req.headers['git-protocol'] ?? '') }, stdio: ['pipe', 'pipe', 'ignore'] })
      req.pipe(child.stdin)
      const chunks: Buffer[] = []
      child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
      child.on('close', code => {
        if (code) { res.writeHead(500); res.end(); return }
        const bytes = Buffer.concat(chunks)
        const split = bytes.indexOf('\r\n\r\n')
        if (split < 0) { res.writeHead(500); res.end(); return }
        for (const line of bytes.subarray(0, split).toString().split('\r\n')) {
          const colon = line.indexOf(':')
          if (colon < 0) continue
          const key = line.slice(0, colon), value = line.slice(colon + 1).trim()
          if (key.toLowerCase() === 'status') res.statusCode = Number(value.split(' ')[0])
          else res.setHeader(key, value)
        }
        res.end(bytes.subarray(split + 4))
      })
      return
    }
    if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401); res.end(); return }
    const path = new URL(req.url!, 'http://localhost').pathname
    const reviewAPI = /^(\/repos\/org\/repo\/pulls|\/api\/v4\/projects\/10\/merge_requests)(?:\/(\d+))?$/.exec(path)
    if (reviewAPI) {
      void (async () => {
        if (pauseLookup) { const pause = pauseLookup; pauseLookup = undefined; await pause() }
        const kind = path.startsWith('/repos') ? 'github' : 'gitlab'
        const url = new URL(req.url!, 'http://localhost')
        const body = req.method === 'POST' ? JSON.parse(await new Promise<string>(resolve => {
          let raw = ''; req.on('data', chunk => raw += chunk); req.on('end', () => resolve(raw))
        })) : null
        const branch = body ? (kind === 'github' ? body.head : body.source_branch) :
          (kind === 'github' ? url.searchParams.get('head')?.split(':').at(-1) : url.searchParams.get('source_branch'))
        const existing = [...reviews.values()].filter(r => r.branch === branch || r.number === Number(reviewAPI[2]))
        if (body) {
          if (existing.length) { res.writeHead(422); res.end(); return }
          assert.equal(kind === 'github' ? body.draft : body.title.startsWith('Draft:'), true)
          const r = { number: ++createCount, branch, target: kind === 'github' ? body.base : body.target_branch, open: true, draft: true }
          reviews.set(kind + ':' + branch, r)
          existing.push(r)
          if (loseCreateResponse) { loseCreateResponse = false; res.destroy(); return }
        }
        const records = await Promise.all(existing.map(async r => {
          const sha = await git(bare, 'rev-parse', 'refs/heads/' + r.branch)
          return kind === 'github' ? { number: r.number, html_url: 'https://github.com/org/repo/pull/' + r.number, state: r.open ? 'open' : 'closed', merged: r.merged ?? false, draft: r.draft,
            head: { ref: r.branch, sha, repo: { id: 10 } }, base: { ref: r.target, repo: { id: 10 } } }
            : { iid: r.number, web_url: 'https://gitlab.com/org/repo/-/merge_requests/' + r.number, state: r.merged ? 'merged' : r.open ? 'opened' : 'closed', draft: r.draft,
              source_branch: r.branch, target_branch: r.target, source_project_id: 10, target_project_id: 10, sha }
        }))
        if (reviewAPI[2] && !records.length) { res.writeHead(404); res.end(); return }
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify(body || reviewAPI[2] ? records[0] : records))
      })().catch(() => { res.writeHead(500); res.end() })
      return
    }
    const body = path === '/user/installations' ? { total_count: 3, installations: [
      { id: 1, permissions: { contents: 'write', pull_requests: 'write' } }, { id: 2, permissions: { contents: 'read' } }, { id: 3, permissions: { contents: 'write', pull_requests: 'read' } },
    ] } : path === '/user/installations/1/repositories' ? { total_count: 2, repositories: [
      { id: 10, full_name: 'org/repo', default_branch: 'main', permissions: { push: true } },
      { id: 11, full_name: 'org/no-push', default_branch: 'main', permissions: { push: false } },
    ] } : path === '/repositories/10' ? { id: 10, full_name: 'org/repo', default_branch: 'main', permissions: { push: true } }
    : path === '/repositories/11' ? { id: 11, full_name: 'org/no-push', default_branch: 'main', permissions: { push: false } }
    : path === '/api/v4/projects/10' ? { id: 10, path_with_namespace: 'org/repo', default_branch: 'main', permissions: { project_access: { access_level: 30 } } }
    : path === '/api/v4/projects/11' ? { id: 11, path_with_namespace: 'org/archived', default_branch: 'main', archived: true, permissions: { project_access: { access_level: 30 } } }
    : path === '/api/v4/projects/12' ? { id: 12, path_with_namespace: 'org/reporter', default_branch: 'main', permissions: { project_access: { access_level: 20 } } }
    : path === '/api/v4/projects' ? [
      { id: 10, path_with_namespace: 'org/repo', default_branch: 'main' },
      { id: 11, path_with_namespace: 'org/archived', default_branch: 'main', archived: true },
    ] : undefined
    if (!body) { res.writeHead(404); res.end(); return }
    res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const apiURL = 'http://127.0.0.1:' + addr.port
  const gitURL = httpGit ? apiURL + '/git' : pathToFileURL(origin).href
  const providers = { github: new GitHubHostingProvider({ apiURL, gitURL }),
    gitlab: new GitLabHostingProvider({ apiURL: apiURL + '/api/v4', gitURL }) }
  const hosting = new GitHosting(providers, async () => token)
  const providerFor = (kind: GitProvider) => providers[kind]
  const db = await openMigratedDatabase({ backend: 'sqlite', path: ':memory:' })
  const store = new StudioStore(db.shared)
  for (const id of ['alice', 'bob']) await store.ensureUser({ id, name: id, email: id + '@local.invalid', role: 'author' })
  const manager = new StoryRepoManager(store, join(dir, 'data'), 'oauth', hosting, { workspaceDir: workspace, sandbox: true })
  return { dir, source, bare, workspace, token, hosting, providerFor, store, manager, firstSha, requests, gitAuth, db, reviews, get createCount() { return createCount }, loseCreateResponse() { loseCreateResponse = true },
    holdReviewLookup() {
      let started!: () => void, release!: () => void
      const ready = new Promise<void>(resolve => { started = resolve })
      const gate = new Promise<void>(resolve => { release = resolve })
      pauseLookup = () => { started(); return gate }
      return { ready, release }
    }, denyGit() { denyGit = true },
    async close() { await db.shared.close(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(dir, { recursive: true, force: true }) } }
}

test('GitHub App and GitLab discovery attach real remotes, pin the base per Thread and refresh remote HEAD', async () => {
  const f = await fixture()
  try {
    for (const kind of ['github', 'gitlab'] as const) {
      assert.deepEqual(await f.hosting.list('alice', kind), [{ id: '10', fullName: 'org/repo', defaultBranch: 'main' }])
      await assert.rejects(f.manager.createStory('alice', { sourceKind: kind, title: 'Invalid', remoteRepoId: '10', storySubdir: '' }), status(400))
      await assert.rejects(f.manager.createStory('alice', { sourceKind: kind, title: 'Invalid', remoteRepoId: '10', storySubdir: 'missing' }), status(400))
      await assert.rejects(f.manager.createStory('alice', { sourceKind: kind, title: 'Invalid', remoteRepoId: '11', storySubdir: 'story' }), status(404))
      if (kind === 'gitlab') await assert.rejects(f.manager.createStory('alice', { sourceKind: kind, title: 'Invalid', remoteRepoId: '12', storySubdir: 'story' }), status(404))
      const beforeSelect = f.requests.length
      const story = await f.manager.createStory('alice', { sourceKind: kind, title: kind, remoteRepoId: '10', storySubdir: 'story' })
      const selectRequests = f.requests.slice(beforeSelect)
      assert.ok(!selectRequests.some(u => u.startsWith('/user/installations') || u.startsWith('/api/v4/projects?')))
      assert.equal(story.remoteRepoId, '10')
      assert.equal(story.remoteFullName, 'org/repo')
      assert.equal(story.defaultBranch, 'main')
      assert.match(story.repoPath, /\/remotes\/alice\//)
      const [initial] = await f.store.listThreads('alice', story.id)
      assert.ok(initial)
      assert.equal(initial.baseSha, await git(f.source, 'rev-parse', 'HEAD'))
      assert.equal(await git(initial.worktreePath, 'branch', '--show-current'), initial.branchName)
      assert.equal((await f.manager.resolveThread('alice', initial.id)).storyRoot, join(initial.worktreePath, 'story'))
      const config = await readFile(join(story.repoPath, '.git', 'config'), 'utf8')
      assert.ok(!config.includes(f.token) && !config.includes(Buffer.from((kind === 'github' ? 'x-access-token' : 'oauth2') + ':' + f.token).toString('base64')))
      assert.ok(!config.includes('extraheader'))
      await assert.rejects(f.manager.resolveThread('bob', initial.id))
      await writeFile(join(f.source, 'story', 'record.md'), kind)
      const next = await commit(f.source)
      await git(f.source, 'push', f.bare, 'main')
      const thread = await f.manager.createThread('alice', story.id, 'New')
      assert.equal(thread.baseSha, next)
      assert.notEqual(thread.baseSha, initial.baseSha)
      assert.equal(await git(initial.worktreePath, 'rev-parse', 'HEAD'), initial.baseSha)
      assert.equal(await readFile(join(thread.worktreePath, 'story', 'record.md'), 'utf8'), kind)
    }
  } finally { await f.close() }
})

test('token refresh failure is a reconnect conflict without the token or provider exception', async () => {
  const auth = { api: { getAccessToken: async () => { throw new Error('private-token') } } } as unknown as StudioAuth
  try {
    await repositoryToken(auth, { gitAccountId: async () => 'account-id' }, 'alice', 'github')
    assert.fail('expected reconnect conflict')
  } catch (error) {
    assert.ok(error instanceof Response)
    assert.equal(error.status, 409)
    const body = await error.text()
    assert.match(body, /Reconnect your GitHub account/)
    assert.doesNotMatch(body, /private-token/)
  }
})

test('remote quotas reject oversize and unsafe trees; managed Stories remain durable', async () => {
  const f = await fixture()
  try {
    const limits = { ownerBytes: 1, globalBytes: 1, storyBytes: 1000, storyBlobs: 100 }
    const manager = new StoryRepoManager(f.store, f.dir, 'oauth', f.hosting, { workspaceDir: f.workspace, limits })
    const managed = await manager.createStory('alice', { sourceKind: 'managed', title: 'Durable' })
    assert.equal(managed.storySubdir, 'story')
    assert.match(managed.repoPath, /\/managed\/alice\//)
    await assert.rejects(manager.createStory('alice', { sourceKind: 'gitlab', title: 'Quota', remoteRepoId: '10', storySubdir: 'story' }), status(413))
    assert.ok(await stat(managed.repoPath))
    assert.deepEqual((await f.store.listStories('alice')).map(s => s.id), [managed.id])
    const tinyStory = new StoryRepoManager(f.store, f.dir, 'oauth', f.hosting, { workspaceDir: f.workspace, limits: { ...limits, ownerBytes: 1e8, globalBytes: 1e8, storyBytes: 1 } })
    await assert.rejects(tinyStory.createStory('alice', { sourceKind: 'gitlab', title: 'Size', remoteRepoId: '10', storySubdir: 'story' }), status(413))
    await symlink('/etc/passwd', join(f.source, 'story', 'unsafe'))
    await commit(f.source); await git(f.source, 'push', f.bare, 'main')
    await assert.rejects(f.manager.createStory('alice', { sourceKind: 'github', title: 'Unsafe', remoteRepoId: '10', storySubdir: 'story' }), status(400))
  } finally { await f.close() }
})

test('quota eviction protects Thread metadata, unpushed branches and retained NovelTea refs', async () => {
  const f = await fixture()
  try {
    const story = await f.manager.createStory('alice', { sourceKind: 'github', title: 'First', remoteRepoId: '10', storySubdir: 'story' })
    const [thread] = await f.store.listThreads('alice', story.id)
    assert.ok(thread)
    const base = await diskBytes(join(f.workspace, 'remotes'))
    const manager = new StoryRepoManager(f.store, f.dir, 'oauth', f.hosting, {
      workspaceDir: f.workspace, limits: { ownerBytes: base + 16384, globalBytes: base + 16384, storyBytes: 100000, storyBlobs: 100 },
    })
    const create = () => manager.createStory('bob', { sourceKind: 'github', title: 'Second', remoteRepoId: '10', storySubdir: 'story' })
    await assert.rejects(create(), status(413))
    await f.manager.archiveThread('alice', thread.id)
    await assert.rejects(create(), status(413))
    assert.equal((await f.manager.resolveThread('alice', thread.id)).storyRoot, join(thread.worktreePath, 'story'))
    await f.manager.removeThreadWorktree('alice', thread.id)
    await f.store.deleteThread('alice', thread.id)
    await assert.rejects(create(), status(413))
    await git(story.repoPath, 'branch', '-D', thread.branchName)
    await git(story.repoPath, 'update-ref', 'refs/noveltea/retained', f.firstSha)
    await assert.rejects(create(), status(413))
    await git(story.repoPath, 'update-ref', '-d', 'refs/noveltea/retained')
    await create()
    await assert.rejects(stat(story.repoPath), { code: 'ENOENT' })
    assert.equal((await f.store.getStory('alice', story.id)).id, story.id)
    // Rehydration must preserve the Story ID and pin a fresh attachment.
    const restored = await f.manager.createThread('alice', story.id, 'Restored')
    assert.equal(restored.storyId, story.id)
    assert.equal(restored.baseSha, f.firstSha)
    assert.equal(await readFile(join(restored.worktreePath, 'story', 'record.md'), 'utf8'), 'initial')
  } finally { await f.close() }
})

test('an unsafe or over-size remote refresh leaves the previous default branch and Thread intact', async () => {
  const f = await fixture()
  try {
    const limits = { ownerBytes: 1e8, globalBytes: 1e8, storyBytes: 32, storyBlobs: 3 }
    const manager = new StoryRepoManager(f.store, f.dir, 'oauth', f.hosting, { workspaceDir: f.workspace, limits })
    const story = await manager.createStory('alice', { sourceKind: 'github', title: 'Existing', remoteRepoId: '10', storySubdir: 'story' })
    const [thread] = await f.store.listThreads('alice', story.id)
    assert.ok(thread)
    await writeFile(join(f.source, 'story', 'record.md'), 'x'.repeat(1000))
    await commit(f.source); await git(f.source, 'push', f.bare, 'main')
    await assert.rejects(manager.createThread('alice', story.id, 'Too large'), status(413))
    assert.equal(await git(story.repoPath, 'rev-parse', 'refs/remotes/origin/main'), f.firstSha)
    assert.equal(await readFile(join(thread.worktreePath, 'story', 'record.md'), 'utf8'), 'initial')
    assert.equal((await f.store.listThreads('alice', story.id)).length, 1)
    await writeFile(join(f.source, 'story', 'record.md'), 'small')
    await git(f.source, 'update-index', '--add', '--cacheinfo', '160000,' + f.firstSha + ',submodule')
    await git(f.source, 'add', 'story')
    await git(f.source, '-c', 'user.name=Test', '-c', 'user.email=test@local.invalid', 'commit', '-m', 'Submodule')
    await git(f.source, 'push', f.bare, 'main')
    await assert.rejects(manager.createThread('alice', story.id, 'Submodule'), status(400))
    assert.equal(await git(story.repoPath, 'rev-parse', 'refs/remotes/origin/main'), f.firstSha)
  } finally { await f.close() }
})

test('GitHub and GitLab smart HTTP Git credentials are ephemeral, including on failure', async () => {
  const f = await fixture(true)
  try {
    for (const kind of ['github', 'gitlab'] as const) {
      const story = await f.manager.createStory('alice', { sourceKind: kind, title: kind, remoteRepoId: '10', storySubdir: 'story' })
      const [thread] = await f.store.listThreads('alice', story.id)
      assert.ok(thread)
      const username = kind === 'github' ? 'x-access-token' : 'oauth2'
      assert.ok(f.gitAuth.includes(username))
      const encoded = Buffer.from(username + ':' + f.token).toString('base64')
      for (const path of [join(story.repoPath, '.git', 'config'), join(thread.worktreePath, '.git'), join(thread.worktreePath, 'story', 'record.md')]) {
        const contents = await readFile(path, 'utf8')
        assert.ok(!contents.includes(f.token) && !contents.includes(encoded))
      }
    }
    f.denyGit()
    try {
      await f.manager.createStory('alice', { sourceKind: 'github', title: 'Denied', remoteRepoId: '10', storySubdir: 'story' })
      assert.fail('Expected Git denial')
    } catch (error) {
      assert.ok(error instanceof Response)
      assert.equal(error.status, 409)
      const body = await error.text()
      assert.match(body, /reconnect/i)
      assert.ok(!body.includes(f.token))
    }
  } finally { await f.close() }
})

test('owner disk, global disk and Story blob limits are independently enforced without orphan cache entries', async () => {
  const f = await fixture()
  try {
    const input = { sourceKind: 'github' as const, title: 'Quota', remoteRepoId: '10', storySubdir: 'story' }
    const defaults = { ownerBytes: 1e8, globalBytes: 1e8, storyBytes: 1e6, storyBlobs: 100 }
    for (const limit of [{ ownerBytes: 1 }, { globalBytes: 1 }]) {
      const manager = new StoryRepoManager(f.store, f.dir, 'oauth', f.hosting, {
        workspaceDir: f.workspace, limits: { ...defaults, ...limit },
      })
      await assert.rejects(manager.createStory('alice', input), status(413))
      assert.deepEqual(await readdir(join(f.workspace, 'remotes', 'alice')), [])
    }
    await writeFile(join(f.source, 'story', 'second.md'), 'another blob')
    await commit(f.source); await git(f.source, 'push', f.bare, 'main')
    const manager = new StoryRepoManager(f.store, f.dir, 'oauth', f.hosting, {
      workspaceDir: f.workspace, limits: { ...defaults, storyBlobs: 1 },
    })
    await assert.rejects(manager.createStory('alice', input), status(413))
    await assert.rejects(manager.createStory('alice', { ...input, storySubdir: 'missing' }), status(400))
    assert.deepEqual(await readdir(join(f.workspace, 'remotes', 'alice')), [])
    assert.deepEqual(await f.store.listStories('alice'), [])
  } finally { await f.close() }
})

const direction = (statement = 'Set on the harbor.') => `---
schema: '0.1'
type: creative-direction
id: creative-direction.harbor
title: Harbor
status: draft
decisions:
  - id: setting
    statement: ${statement}
    origin: user
    authority: user-protected
premise: A watchkeeper races the tide.
central_conflict: The fleet cannot see the fog bank.
genre: Adventure
tone: Quiet tension
player_experience: Warn the fleet.
scope: One evening on the quay.
---
Mara keeps watch.
`

test('Draft Publication reconciles an ambiguous create and republishes the same review after explicit confirmation', async () => {
  const f = await fixture(true)
  const saver = SqliteSaver.fromConnString(':memory:')
  try {
    await rm(join(f.source, 'story/record.md'))
    await mkdir(join(f.source, 'story/creative-direction'))
    await writeFile(join(f.source, 'story/creative-direction/harbor.md'), direction())
    await commit(f.source)
    await git(f.source, 'push', f.bare, 'main')
    const turns = new EmbeddedTurnService(f.store, f.manager, new SettingsService(f.store), {
      runtime: { async run() { throw new Error('Unexpected agent invocation') } },
      checkpointer: saver, steeringStore: new KyselySteeringStore(f.db.shared),
    })
    const service = new PublicationService(f.store, f.manager, turns, f.hosting)
    for (const kind of ['github', 'gitlab'] as const) {
      const story = await f.manager.createStory('alice', { sourceKind: kind, title: kind, remoteRepoId: '10', storySubdir: 'story' })
      const [thread] = await f.store.listThreads('alice', story.id)
      const key = { ownerId: 'alice', threadId: thread!.id }
      const path = join(thread!.worktreePath, 'story/creative-direction/harbor.md')
      await writeFile(path, direction('Set on Mars.'))
      const head = await commit(thread!.worktreePath)
      const held = f.holdReviewLookup()
      const pendingPreview = service.preview(key)
      await held.ready
      try {
        await assert.rejects(turns.startTurn({ ...key, objective: 'Must not start mid-Publication' }), /already running/)
        await assert.rejects(service.publish(key, { commitSha: head, confirmProtectedCanon: true }), status(409))
      } finally { held.release() }
      const preview = await pendingPreview
      assert.equal(preview.commitSha, head)
      assert.equal(preview.protection, 'checked')
      assert.equal(preview.protectedFindings.length, 1)
      assert.deepEqual(preview.blockers, [])
      await assert.rejects(service.publish(key, { commitSha: head, confirmProtectedCanon: false }), status(409))
      assert.equal(await git(f.bare, 'branch', '--list', thread!.branchName), '')
      f.loseCreateResponse()
      const before = f.createCount
      await assert.rejects(service.publish(key, { commitSha: head, confirmProtectedCanon: true }), status(502))
      assert.equal(f.createCount, before + 1)
      assert.equal((await f.store.getPublication('alice', key.threadId))?.phase, 'pending')
      // A new service instance has no in-memory publication state.
      const recovered = new PublicationService(f.store, f.manager, turns, f.hosting)
      const linked = await recovered.publish(key, { commitSha: head, confirmProtectedCanon: true })
      assert.equal(linked.linked?.number, before + 1)
      assert.equal(f.createCount, before + 1)
      assert.equal(await git(f.bare, 'rev-parse', thread!.branchName), head)
      await writeFile(path, direction('Set on Venus.'))
      const next = await commit(thread!.worktreePath)
      await assert.rejects(service.publish(key, { commitSha: head, confirmProtectedCanon: true }), status(409))
      const updated = await service.publish(key, { commitSha: next, confirmProtectedCanon: true })
      assert.equal(updated.linked?.number, linked.linked?.number)
      assert.equal(updated.linked?.headSha, next)
      const persisted = await f.store.getPublication('alice', key.threadId)
      assert.equal(persisted?.phase, 'linked')
      assert.equal(persisted?.headSha, next)
      assert.equal(persisted?.number, linked.linked?.number)
      assert.equal(f.createCount, before + 1)
      const wrongOwner = await threadPublicationResponse(service, { ...key, ownerId: 'bob' },
        new Request('http://localhost/publication', { method: 'POST', body: JSON.stringify({ commitSha: next, confirmProtectedCanon: true }) }))
      assert.equal(wrongOwner.status, 409)
      const review = f.reviews.get(kind + ':' + thread!.branchName)!
      review.draft = false
      await assert.rejects(service.publish(key, { commitSha: next, confirmProtectedCanon: true }), status(409))
      review.draft = true; review.open = false
      await assert.rejects(service.publish(key, { commitSha: next, confirmProtectedCanon: true }), status(409))
      assert.equal(await git(f.bare, 'rev-parse', thread!.branchName), next)
      review.merged = true
      await assert.rejects(service.publish(key, { commitSha: next, confirmProtectedCanon: true }), status(409))
      assert.equal(await git(f.bare, 'rev-parse', thread!.branchName), next)
      review.merged = false; review.open = true
      const external = join(f.dir, 'external-' + kind)
      await git(f.dir, 'clone', '--branch', thread!.branchName, f.bare, external)
      await writeFile(join(external, 'outside.txt'), 'External author edit')
      const externalHead = await commit(external)
      await git(external, 'push', 'origin', thread!.branchName)
      await writeFile(path, direction('Set on Jupiter.'))
      const divergent = await commit(thread!.worktreePath)
      assert.match((await service.preview(key)).blockers.join(' '), /diverged/)
      await assert.rejects(service.publish(key, { commitSha: divergent, confirmProtectedCanon: true }), status(409))
      assert.equal(await git(f.bare, 'rev-parse', thread!.branchName), externalHead)
      const config = await readFile(join(story.repoPath, '.git/config'), 'utf8')
      assert.ok(!config.includes(f.token) && !config.includes('extraheader'))
      assert.ok(f.gitAuth.includes(kind === 'github' ? 'x-access-token' : 'oauth2'))
    }
  } finally { saver.db.close(); await f.close() }
})

test('Publication refuses invalid native history and structural errors, but verifies a genuinely empty baseline', async () => {
  const f = await fixture()
  const saver = SqliteSaver.fromConnString(':memory:')
  try {
    const turns = new EmbeddedTurnService(f.store, f.manager, new SettingsService(f.store), {
      runtime: { async run() { throw new Error('Unexpected agent invocation') } },
      checkpointer: saver, steeringStore: new KyselySteeringStore(f.db.shared),
    })
    const service = new PublicationService(f.store, f.manager, turns, f.hosting)
    // The first baseline contains malformed Story Markdown. Fixing the current
    // revision cannot retroactively certify its historical Protected canon.
    const invalidStory = await f.manager.createStory('alice', { sourceKind: 'github', title: 'Invalid baseline', remoteRepoId: '10', storySubdir: 'story' })
    const [invalidThread] = await f.store.listThreads('alice', invalidStory.id)
    const invalidKey = { ownerId: 'alice', threadId: invalidThread!.id }
    await rm(join(invalidThread!.worktreePath, 'story/record.md'))
    await mkdir(join(invalidThread!.worktreePath, 'story/creative-direction'))
    await writeFile(join(invalidThread!.worktreePath, 'story/creative-direction/harbor.md'), direction())
    const invalidHead = await commit(invalidThread!.worktreePath)
    const invalid = await service.preview(invalidKey)
    assert.equal(invalid.protection, 'unverified')
    assert.ok(invalid.diagnostics.some(d => d.code === 'baseline-invalid'))
    await assert.rejects(service.publish(invalidKey, { commitSha: invalidHead, confirmProtectedCanon: true }), status(409))
    assert.equal(await git(f.bare, 'branch', '--list', invalidThread!.branchName), '')

    await rm(join(f.source, 'story/record.md'))
    await writeFile(join(f.source, 'story/.gitkeep'), '')
    await commit(f.source)
    await git(f.source, 'push', f.bare, 'main')
    for (const kind of ['github', 'gitlab'] as const) {
      const story = await f.manager.createStory('alice', { sourceKind: kind, title: 'Empty baseline', remoteRepoId: '10', storySubdir: 'story' })
      const [thread] = await f.store.listThreads('alice', story.id)
      const key = { ownerId: 'alice', threadId: thread!.id }
      const directory = join(thread!.worktreePath, 'story/creative-direction')
      await mkdir(directory)
      const path = join(directory, 'harbor.md')
      await writeFile(path, direction().replace('tone: Quiet tension', 'invalid: Quiet tension'))
      const broken = await commit(thread!.worktreePath)
      // A working-tree file hidden from Git status must not substitute for
      // the invalid committed blob that is actually being published.
      await git(thread!.worktreePath, 'update-index', '--assume-unchanged', 'story/creative-direction/harbor.md')
      await writeFile(path, direction())
      assert.equal(await git(thread!.worktreePath, 'status', '--porcelain'), '')
      const blocked = await service.preview(key)
      assert.ok(blocked.diagnostics.some(d => d.severity === 'error'))
      assert.match(blocked.blockers.join(' '), /structural validation/)
      await assert.rejects(service.publish(key, { commitSha: broken, confirmProtectedCanon: true }), status(409))
      assert.equal(await git(f.bare, 'branch', '--list', thread!.branchName), '')
      await git(thread!.worktreePath, 'update-index', '--no-assume-unchanged', 'story/creative-direction/harbor.md')
      await writeFile(path, direction())
      const valid = await commit(thread!.worktreePath)
      const preview = await service.preview(key)
      assert.equal(preview.protection, 'checked')
      assert.deepEqual(preview.protectedFindings, [])
      assert.deepEqual(preview.blockers, [])
      const published = await service.publish(key, { commitSha: valid, confirmProtectedCanon: false })
      assert.equal(published.linked?.headSha, valid)
    }
  } finally { saver.db.close(); await f.close() }
})


test('Worker RPC attaches remote Git Stories, refreshes Threads and publishes a verified Draft without worker OAuth secrets', async () => {
  const f = await fixture(true)
  const saver = SqliteSaver.fromConnString(':memory:')
  const workerHosting = new GitHosting({}, async () => { throw new Error('Worker must not resolve OAuth credentials') })
  const repos = new StoryRepoManager(f.store, f.dir, 'oauth', workerHosting, { workspaceDir: f.workspace })
  const turns = new EmbeddedTurnService(f.store, repos, new SettingsService(f.store), {
    runtime: { async run() { throw new Error('Unexpected agent invocation') } },
    checkpointer: saver, steeringStore: new KyselySteeringStore(f.db.shared),
  })
  const publication = new PublicationService(f.store, repos, turns, workerHosting, f.providerFor)
  const worker = await workerFixture({ store: f.store, turns, repos, inspector: turns.inspector, publication,
    vault: new PiVault(f.db.shared, Buffer.alloc(32, 8)) }, f.hosting, f.providerFor)
  try {
    await rm(join(f.source, 'story/record.md'))
    await mkdir(join(f.source, 'story/creative-direction'))
    await writeFile(join(f.source, 'story/creative-direction/harbor.md'), direction())
    await commit(f.source)
    await git(f.source, 'push', f.bare, 'main')
    for (const kind of ['github', 'gitlab'] as const) {
      const story = await worker.repos.createStory('alice', { sourceKind: kind, title: kind, remoteRepoId: '10', storySubdir: 'story' })
      const initial = (await f.store.listThreads('alice', story.id))[0]!
      const key = { ownerId: 'alice', threadId: initial.id }
      await assert.rejects(worker.inspector.catalog({ ...key, ownerId: 'bob' }), status(404))
      const next = await worker.repos.createThread('alice', story.id, 'New Thread')
      assert.equal(next.baseSha, initial.baseSha)
      await worker.repos.renameThread('alice', next.id, 'Renamed')
      assert.equal((await f.store.getThread('alice', next.id)).title, 'Renamed')
      await writeFile(join(initial.worktreePath, 'story/creative-direction/harbor.md'), direction('Set on Mars.'))
      const head = await commit(initial.worktreePath)
      const preview = await worker.publication.preview(key)
      assert.equal(preview.commitSha, head)
      assert.equal(preview.protectedFindings.length, 1)
      assert.deepEqual(preview.blockers, [])
      await assert.rejects(worker.publication.publish(key, { commitSha: head, confirmProtectedCanon: false }), status(409))
      const linked = await worker.publication.publish(key, { commitSha: head, confirmProtectedCanon: true })
      assert.equal(linked.linked?.headSha, head)
      assert.equal(await git(f.bare, 'rev-parse', initial.branchName), head)
      const config = await readFile(join(story.repoPath, '.git/config'), 'utf8')
      assert.ok(!config.includes(f.token) && !config.includes('extraheader'))
      // The RPC schema rejects arbitrary credential forwarding destinations.
      await assert.rejects(worker.rpc.call('createStory', 'alice', {
        sourceKind: kind, title: 'Bad URL', remoteRepoId: '10', storySubdir: 'story',
      }, { kind, repo: { id: '10', fullName: 'org/repo', defaultBranch: 'main' }, cloneURL: 'https://other.invalid/repo.git', token: f.token }), status(400))
    }
  } finally { await worker.close(); saver.db.close(); await f.close() }
})
