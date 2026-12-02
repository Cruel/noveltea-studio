import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, rm, writeFile, readFile, stat, symlink, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { openCurrentTestDatabase as openMigratedDatabase, seedGitConnections } from './current-schema-fixture'
import { StudioStore } from '../src/db/studio-store'
import { withDisposablePostgres } from '../src/db/disposable-postgres'
import type { DatabaseOptions } from '../src/db/kysely-connection'
import { StoryRepoManager } from '../src/lib/story-repo.server'
import { GitHosting } from '../src/lib/git-hosting.server'
import { EmbeddedTurnService } from '../src/lib/embedded-turn-service.server'
import { SettingsService } from '../src/lib/settings.server'
import { KyselySteeringStore } from '../src/db/steering-store'
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite'
import { PublicationService } from '../src/lib/publication.server'
import { threadPublicationResponse } from '../src/lib/publication-http.server'
import { diskBytes } from '../src/lib/remote-cache.server'
import { resolveSandboxMount } from '../src/lib/sandbox-controller.server'
import { PiVault } from '../src/lib/pi-credentials.server'
import { workerFixture } from './worker-fixture'
import { gitHostFixture } from './git-host-fixture'
import type { GitProvider } from '../src/lib/auth-config'

const git = async (cwd: string, ...args: string[]) => (await promisify(execFile)('git', args, { cwd })).stdout.trim()
const commit = async (cwd: string) => {
  await git(cwd, 'add', '.')
  await git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@local.invalid', 'commit', '-m', 'Change')
  return git(cwd, 'rev-parse', 'HEAD')
}
const status = (code: number) => (error: unknown) => error instanceof Response && error.status === code

async function fixture(httpGit = false, options: DatabaseOptions = { backend: 'sqlite', path: ':memory:' }) {
  const host = await gitHostFixture(httpGit)
  const { dir, workspace, providers, token } = host
  const hosting = new GitHosting(providers, async () => token)
  const providerFor = (kind: GitProvider) => providers[kind]
  const db = await openMigratedDatabase(options)
  const store = new StudioStore(db.shared)
  for (const id of ['alice', 'bob']) { await store.ensureUser({ id, name: id, email: id + '@local.invalid', role: 'author' }); await seedGitConnections(db.db, id) }
  const manager = new StoryRepoManager(store, join(dir, 'data'), 'oauth', hosting, { workspaceDir: workspace, sandbox: true })
  return { ...host, hosting, providerFor, store, manager, db,
    get createCount() { return host.createCount },
    async close() { await db.shared.close(); await host.close() } }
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

test('verified import rejects stale and non-candidate selections, retains invalid Story diagnostics and opens existing Story', async () => {
  const f = await fixture(true)
  try {
    for (const kind of ['github', 'gitlab'] as const) {
      const repo = await f.store.registerRemote('alice', kind, (await f.store.gitConnection('alice', kind))!.id,
        { id: '10', fullName: 'org/repo', defaultBranch: 'main' })
      const input = { sourceKind: kind, remoteRepoId: '10', repositoryId: repo.id, storySubdir: 'story', title: 'Imported', importPin: { commit: await git(f.source, 'rev-parse', 'HEAD'), branch: 'main' } }
      if (kind === 'github') await assert.rejects(f.manager.createStory('alice', input), status(400))
      await mkdir(join(f.source, 'story/characters'), { recursive: true })
      await writeFile(join(f.source, 'story/characters/broken.md'), '---\ninvalid: [' + kind + '\n---\n')
      const head = await commit(f.source)
      await git(f.source, 'push', f.bare, 'main')
      await assert.rejects(f.manager.createStory('alice', input), status(409))
      const selected = { ...input, importPin: { commit: head, branch: 'main' } }
      await git(f.bare, 'update-ref', 'refs/heads/alternate', head)
      f.setDefaultBranch('alternate')
      await assert.rejects(f.manager.createStory('alice', selected), status(409))
      f.setDefaultBranch('main')
      const imported = await f.manager.createStory('alice', selected)
      assert.ok(imported.importDiagnostics?.length)
      const [thread] = await f.store.listThreads('alice', imported.id)
      assert.equal(thread!.baseSha, head)
      assert.equal(thread!.publicationTargetBranch, 'main')
      assert.equal((await f.manager.createStory('alice', selected)).id, imported.id)
      assert.equal((await f.store.listThreads('alice', imported.id)).length, 1)
    }
  } catch (error) { if (error instanceof Response) throw new Error(await error.text()); throw error } finally { await f.close() }
})

test('verified import evaluates effective Git attributes only for selected Story files', async () => {
  const f = await fixture(true)
  try {
    await mkdir(join(f.source, 'story/characters'), { recursive: true })
    await writeFile(join(f.source, 'story/characters/broken.md'), '---\ninvalid: [\n---\n')
    await writeFile(join(f.source, '.gitattributes'), 'vendor/** filter=lfs\n')
    let head = await commit(f.source)
    await git(f.source, 'push', f.bare, 'main')
    for (const kind of ['github', 'gitlab'] as const) {
      const repo = await f.store.registerRemote('alice', kind, (await f.store.gitConnection('alice', kind))!.id,
        { id: '10', fullName: 'org/repo', defaultBranch: 'main' })
      const story = await f.manager.createStory('alice', { sourceKind: kind, remoteRepoId: '10', repositoryId: repo.id,
        storySubdir: 'story', title: 'Imported', importPin: { commit: head, branch: 'main' } })
      assert.ok(story.importDiagnostics?.length, 'safe invalid Story must reach native validation')
    }
    await writeFile(join(f.source, '.gitattributes'), 'vendor/** filter=lfs\nstory/characters/broken.md filter=lfs\n')
    head = await commit(f.source)
    await git(f.source, 'push', f.bare, 'main')
    for (const kind of ['github', 'gitlab'] as const) {
      const repo = await f.store.registerRemote('bob', kind, (await f.store.gitConnection('bob', kind))!.id,
        { id: '10', fullName: 'org/repo', defaultBranch: 'main' })
      const input = { sourceKind: kind, remoteRepoId: '10', repositoryId: repo.id, storySubdir: 'story',
        title: 'Rejected', importPin: { commit: head, branch: 'main' } }
      await assert.rejects(f.manager.createStory('bob', input), status(400))
    }
    assert.deepEqual(await f.store.listStories('bob'), [])
    await writeFile(join(f.source, 'story/characters/.gitattributes'), 'broken.md -filter\n')
    head = await commit(f.source)
    await git(f.source, 'push', f.bare, 'main')
    for (const kind of ['github', 'gitlab'] as const) {
      const repo = await f.store.findRepository('bob', { sourceKind: kind, remoteRepoId: '10' })
      const story = await f.manager.createStory('bob', { sourceKind: kind, remoteRepoId: '10', repositoryId: repo!.id,
        storySubdir: 'story', title: 'Overridden', importPin: { commit: head, branch: 'main' } })
      assert.ok(story.importDiagnostics?.length, 'a nested explicit override removes the inherited filter')
    }
  } catch (error) { if (error instanceof Response) throw new Error(await error.text()); throw error }
  finally { await f.close() }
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

test('remote fork admission reserves base and retained draft checkout growth before materialization', async () => {
  const f = await fixture(true)
  const saver = SqliteSaver.fromConnString(':memory:')
  try {
    const story = await f.manager.createStory('alice', { sourceKind: 'github', title: 'Existing', remoteRepoId: '10', storySubdir: 'story' })
    const [thread] = await f.store.listThreads('alice', story.id)
    assert.ok(thread?.baseSha)
    const base = thread.baseSha
    const worktree = thread.worktreePath
    await writeFile(join(worktree, 'story/large.md'), 'draft '.repeat(16384))
    await git(worktree, 'add', 'story/large.md')
    const tree = await git(worktree, 'write-tree')
    const draft = await git(worktree, '-c', 'user.name=Test', '-c', 'user.email=test@local.invalid', 'commit-tree', tree, '-p', base, '-m', 'Draft')
    await git(worktree, 'update-ref', 'refs/noveltea/drafts/' + thread.id + '/test', draft)
    await git(worktree, 'reset', '--hard', base)
    const ownerBytes = await diskBytes(join(f.workspace, 'remotes', 'alice'))
    const globalBytes = await diskBytes(join(f.workspace, 'remotes'))
    const manager = new StoryRepoManager(f.store, f.dir, 'oauth', f.hosting, { workspaceDir: f.workspace, sandbox: true,
      limits: { ownerBytes: ownerBytes + 16384, globalBytes: globalBytes + 16384, storyBytes: 1e8, storyBlobs: 100 } })
    // The existing checkout and another base checkout fit; the retained draft
    // does not. Admission must count staged bytes even with no target present.
    await manager.serializeAttachments(async () => {
      await manager.admitFork('alice', story.id, { commitSha: base, draftSha: null }, 'before')
      await manager.admitFork('alice', story.id, { commitSha: base, draftSha: draft }, 'after')
      await assert.rejects(manager.admitFork('alice', story.id, { commitSha: base, draftSha: draft }, 'before'), status(413))
    })
    const channels = { ownerId: 'alice', threadId: thread.id, storyRoot: join(worktree, 'story'),
      branchRef: 'refs/heads/' + thread.branchName, commitSha: base, draftSha: draft, objective: 'Retained draft' }
    const checkpoint = { v: 4, id: 'quota-checkpoint', ts: new Date().toISOString(),
      channel_versions: Object.fromEntries(Object.keys(channels).map(key => [key, 1])),
      versions_seen: {}, channel_values: channels }
    await saver.put({ configurable: { thread_id: JSON.stringify(['alice', thread.id]), checkpoint_ns: '' } },
      checkpoint, { source: 'loop', step: 1, parents: {} })
    const turns = new EmbeddedTurnService(f.store, manager, new SettingsService(f.store), {
      runtime: { async run() { throw new Error('Unexpected agent invocation') } },
      checkpointer: saver, steeringStore: new KyselySteeringStore(f.db.shared),
    })
    const worktrees = await git(story.repoPath, 'worktree', 'list', '--porcelain')
    const refs = await git(story.repoPath, 'show-ref')
    await assert.rejects(turns.forkThread({ ownerId: 'alice', threadId: thread.id, title: 'Quota rejected', checkpointId: checkpoint.id }), status(413))
    assert.equal(await git(story.repoPath, 'worktree', 'list', '--porcelain'), worktrees)
    assert.equal(await git(story.repoPath, 'show-ref'), refs)
    assert.equal((await f.store.listThreads('alice', story.id)).length, 1)
  } catch (error) { if (error instanceof Response) throw new Error(await error.text()); throw error }
  finally { saver.db.close(); await f.close() }
})

test('remote fork reserves the full pinned non-cone index before git worktree add', async () => {
  const f = await fixture(true)
  const saver = SqliteSaver.fromConnString(':memory:')
  const priorTrace = process.env.GIT_TRACE
  try {
    const vendor = join(f.source, 'vendor')
    await mkdir(vendor)
    for (let i = 0; i < 5000; i += 100)
      await Promise.all(Array.from({ length: 100 }, (_, j) =>
        writeFile(join(vendor, 'file-' + (i + j).toString().padStart(5, '0') + '.txt'), 'unrelated')))
    const pinned = await commit(f.source)
    await git(f.source, 'push', f.bare, 'main')
    const unrelatedOid = await git(f.source, 'rev-parse', 'HEAD:vendor/file-00000.txt')
    const story = await f.manager.createStory('alice', { sourceKind: 'github', title: 'Tiny Story', remoteRepoId: '10', storySubdir: 'story' })
    const [thread] = await f.store.listThreads('alice', story.id)
    assert.equal(thread!.baseSha, pinned)
    const index = await git(thread!.worktreePath, 'rev-parse', '--path-format=absolute', '--git-path', 'index')
    const headroom = 64 * 1024
    assert.ok((await stat(index)).size > headroom, 'the real non-cone index alone exceeds the remaining quota')
    assert.equal(await readFile(join(thread!.worktreePath, 'story/record.md'), 'utf8'), 'initial')
    await assert.rejects(stat(join(thread!.worktreePath, 'vendor')), { code: 'ENOENT' })
    // The current default revision has a much smaller index: admission must
    // measure the historical checkpoint, not the current upstream tree.
    await rm(vendor, { recursive: true })
    await commit(f.source)
    await git(f.source, 'push', f.bare, 'main')
    const current = await f.manager.createThread('alice', story.id, 'Smaller default')
    const currentIndex = await git(current.worktreePath, 'rev-parse', '--path-format=absolute', '--git-path', 'index')
    assert.ok((await stat(currentIndex)).size < headroom)
    const channels = { ownerId: 'alice', threadId: thread!.id, storyRoot: join(thread!.worktreePath, 'story'),
      branchRef: 'refs/heads/' + thread!.branchName, commitSha: pinned, draftSha: null, objective: 'Historical fork',
      mode: 'autonomous', activeUnits: [], plan: [], reviewRound: 0 }
    const checkpoint = { v: 4, id: 'index-quota-checkpoint', ts: new Date().toISOString(),
      channel_versions: Object.fromEntries(Object.keys(channels).map(key => [key, 1])),
      versions_seen: {}, channel_values: channels }
    await saver.put({ configurable: { thread_id: JSON.stringify(['alice', thread!.id]), checkpoint_ns: '' } },
      checkpoint, { source: 'loop', step: 1, parents: {} })
    const ownerBytes = await diskBytes(join(f.workspace, 'remotes', 'alice'))
    const globalBytes = await diskBytes(join(f.workspace, 'remotes'))
    const worktrees = await git(story.repoPath, 'worktree', 'list', '--porcelain')
    const refs = await git(story.repoPath, 'show-ref')
    const trace = join(f.dir, 'fork-git.trace')
    const fork = (ownerRoom: number, globalRoom: number) => {
      const manager = new StoryRepoManager(f.store, f.dir, 'oauth', f.hosting, { workspaceDir: f.workspace, sandbox: true,
        limits: { ownerBytes: ownerBytes + ownerRoom, globalBytes: globalBytes + globalRoom, storyBytes: 1024, storyBlobs: 10 } })
      const turns = new EmbeddedTurnService(f.store, manager, new SettingsService(f.store), {
        runtime: { async run() { throw new Error('Unexpected agent invocation') } },
        checkpointer: saver, steeringStore: new KyselySteeringStore(f.db.shared),
      })
      return turns.forkThread({ ownerId: 'alice', threadId: thread!.id, title: 'Historical fork', checkpointId: checkpoint.id })
    }
    const requestsBefore = f.requests.length
    f.denyGit()
    process.env.GIT_TRACE = trace
    for (const [ownerRoom, globalRoom] of [[headroom, 4e6], [4e6, headroom]] as const) {
      await writeFile(trace, '')
      await assert.rejects(fork(ownerRoom, globalRoom), status(413))
      const commands = await readFile(trace, 'utf8')
      assert.match(commands, /git rev-parse/, 'Git trace must be active')
      assert.doesNotMatch(commands, /git worktree add/, 'quota rejection must precede worktree creation')
      assert.equal(await git(story.repoPath, 'worktree', 'list', '--porcelain'), worktrees)
      assert.equal(await git(story.repoPath, 'show-ref'), refs)
      assert.equal((await f.store.listThreads('alice', story.id)).length, 2)
    }
    await writeFile(trace, '')
    const result = await fork(4e6, 4e6)
    assert.match(await readFile(trace, 'utf8'), /git worktree add/, 'positive control proves the trace detects worktree creation')
    const target = await f.store.getThread('alice', result.threadId)
    assert.equal(target.baseSha, pinned)
    assert.equal(await git(target.worktreePath, 'rev-parse', 'HEAD'), pinned)
    await assert.rejects(stat(join(target.worktreePath, 'vendor')), { code: 'ENOENT' })
    assert.equal(f.requests.length, requestsBefore)
    const objects = await git(story.repoPath, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)')
    assert.ok(!objects.split('\n').includes(unrelatedOid), 'index accounting must not hydrate unrelated blobs')
  } catch (error) { if (error instanceof Response) throw new Error(await error.text()); throw error }
  finally {
    if (priorTrace === undefined) delete process.env.GIT_TRACE
    else process.env.GIT_TRACE = priorTrace
    saver.db.close()
    await f.close()
  }
})

test('remote admission streams monorepo index metadata beyond the buffered Git output limit', async () => {
  const f = await fixture(true)
  try {
    // Reuse one large subtree at many paths. This creates a real revision
    // with >32 MiB of recursive path output without writing 131k source files.
    const gitWithInput = async (input: string, ...args: string[]) => {
      const command = promisify(execFile)('git', args, { cwd: f.source })
      command.child.stdin!.end(input)
      return (await command).stdout.trim()
    }
    const unrelated = await gitWithInput('unrelated content', 'hash-object', '-w', '--stdin')
    const names = Array.from({ length: 512 }, (_, i) => 'file-' + i.toString().padStart(4, '0') + '-' + 'x'.repeat(190) + 'é')
    const dirs = Array.from({ length: 256 }, (_, i) => 'vendor-' + i.toString().padStart(3, '0') + '-' + 'y'.repeat(140))
    const subtree = await gitWithInput(names.map(name => '100644 blob ' + unrelated + '\t' + name + '\0').join(''), 'mktree', '-z')
    const storyTree = await git(f.source, 'rev-parse', 'HEAD:story')
    const tree = await gitWithInput(['040000 tree ' + storyTree + '\tstory\0',
      ...dirs.map(dir => '040000 tree ' + subtree + '\t' + dir + '\0')].join(''), 'mktree', '-z')
    const pinned = await git(f.source, '-c', 'user.name=Test', '-c', 'user.email=test@local.invalid',
      'commit-tree', tree, '-p', f.firstSha, '-m', 'Large monorepo')
    await git(f.source, 'push', f.bare, pinned + ':refs/heads/main')
    const listingBytes = dirs.reduce((sum, dir) => sum + Buffer.byteLength(dir) + 1 +
      names.reduce((total, name) => total + Buffer.byteLength(dir + '/' + name) + 1, 0), 0)
    assert.ok(listingBytes > 32 * 1024 ** 2)
    const limits = { ownerBytes: 256 * 1024 ** 2, globalBytes: 256 * 1024 ** 2, storyBytes: 1024, storyBlobs: 10 }
    const manager = new StoryRepoManager(f.store, f.dir, 'oauth', f.hosting, { workspaceDir: f.workspace, sandbox: true, limits })
    const story = await manager.createStory('alice', { sourceKind: 'github', title: 'Tiny Story', remoteRepoId: '10', storySubdir: 'story' })
    const [thread] = await f.store.listThreads('alice', story.id)
    assert.equal(thread!.baseSha, pinned)
    assert.equal(await readFile(join(thread!.worktreePath, 'story/record.md'), 'utf8'), 'initial')
    await assert.rejects(stat(join(thread!.worktreePath, dirs[0]!)), { code: 'ENOENT' })
    const index = await git(thread!.worktreePath, 'rev-parse', '--path-format=absolute', '--git-path', 'index')
    assert.ok(await diskBytes(index) > 32 * 1024 ** 2)
    assert.ok(await diskBytes(join(f.workspace, 'remotes')) < limits.globalBytes)
    const requestsBefore = f.requests.length
    f.denyGit()
    await manager.serializeAttachments(() => manager.admitFork('alice', story.id, { commitSha: pinned, draftSha: null }, 'before'))
    const ownerBytes = await diskBytes(join(f.workspace, 'remotes', 'alice'))
    const constrained = new StoryRepoManager(f.store, f.dir, 'oauth', f.hosting, { workspaceDir: f.workspace, sandbox: true,
      limits: { ...limits, ownerBytes: ownerBytes + 32 * 1024 ** 2 } })
    await assert.rejects(constrained.serializeAttachments(() => constrained.admitFork('alice', story.id, { commitSha: pinned, draftSha: null }, 'before')), status(413))
    const objects = await git(story.repoPath, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)')
    assert.ok(!objects.split('\n').includes(unrelated))
    assert.equal(f.requests.length, requestsBefore)
  } catch (error) { if (error instanceof Response) throw new Error(await error.text()); throw error }
  finally { await f.close() }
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
    await git(f.source, 'update-index', '--add', '--cacheinfo', '160000,' + f.firstSha + ',story/submodule')
    await git(f.source, 'add', 'story/record.md')
    await git(f.source, '-c', 'user.name=Test', '-c', 'user.email=test@local.invalid', 'commit', '-m', 'Submodule')
    await git(f.source, 'push', f.bare, 'main')
    await assert.rejects(manager.createThread('alice', story.id, 'Submodule'), status(400))
    assert.equal(await git(story.repoPath, 'rev-parse', 'refs/remotes/origin/main'), f.firstSha)
  } finally { await f.close() }
})

test('failed live remote refresh restores config, refs, shallow boundaries and packs', async () => {
  for (const converted of [true, false]) {
    const f = await fixture(true)
    try {
      const story = await f.manager.createStory('alice', { sourceKind: 'github', title: 'Existing', remoteRepoId: '10', storySubdir: 'story' })
      const [thread] = await f.store.listThreads('alice', story.id)
      const keys = ['remote.origin.promisor', 'remote.origin.partialclonefilter']
      if (converted) {
        for (const key of keys) await git(story.repoPath, 'config', '--unset-all', key)
      } else {
        await git(story.repoPath, 'config', 'remote.origin.promisor', 'false')
        await git(story.repoPath, 'config', 'remote.origin.partialclonefilter', 'blob:limit=1024')
      }
      const config = async () => Promise.all([...keys, 'remote.origin.url'].map(key =>
        git(story.repoPath, 'config', '--get-all', key).catch((error: { code?: number }) => {
          if (error.code !== 1) throw error
          return null
        })))
      const beforeConfig = await config()
      const gitPath = (name: string) => git(story.repoPath, 'rev-parse', '--path-format=absolute', '--git-path', name)
      const packDir = await gitPath('objects/pack')
      const beforePacks = (await readdir(packDir)).sort()
      const shallow = await gitPath('shallow')
      const beforeShallow = await readFile(shallow, 'utf8')
      const beforeRef = await git(story.repoPath, 'rev-parse', 'refs/remotes/origin/main')
      // Fail at the final live ref update, after the staged clone has passed.
      await writeFile(join(f.source, 'story/record.md'), 'refresh')
      await commit(f.source)
      await git(f.source, 'push', f.bare, 'main')
      f.renameRepository('org/renamed')
      const lock = await gitPath('refs/remotes/origin/main.lock')
      await mkdir(join(lock, '..'), { recursive: true })
      await writeFile(lock, '', { flag: 'wx' })
      try {
        await assert.rejects(f.manager.createThread('alice', story.id, 'Failed refresh'), /cannot lock ref/)
      } finally { await rm(lock, { force: true }) }
      assert.deepEqual(await config(), beforeConfig)
      assert.deepEqual((await readdir(packDir)).sort(), beforePacks)
      assert.equal(await readFile(shallow, 'utf8'), beforeShallow)
      assert.equal(await git(story.repoPath, 'rev-parse', 'refs/remotes/origin/main'), beforeRef)
      assert.equal((await f.store.listThreads('alice', story.id)).length, 1)
      assert.equal(await readFile(join(thread!.worktreePath, 'story/record.md'), 'utf8'), 'initial')
      const refreshed = await f.manager.createThread('alice', story.id, 'Retry refresh')
      assert.equal(await readFile(join(refreshed.worktreePath, 'story/record.md'), 'utf8'), 'refresh')
    } finally { await f.close() }
  }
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
      await f.manager.createStory('bob', { sourceKind: 'github', title: 'Denied', remoteRepoId: '10', storySubdir: 'story' })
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

test('pinned Draft Publication survives default and name changes and preserves unrelated monorepo trees across owners', async () => {
  for (const kind of ['github', 'gitlab'] as const) {
    const f = await fixture(true)
    const saver = SqliteSaver.fromConnString(':memory:')
    try {
      await rm(join(f.source, 'story/record.md'))
      await mkdir(join(f.source, 'story/creative-direction'))
      await writeFile(join(f.source, 'story/creative-direction/harbor.md'), direction())
      await mkdir(join(f.source, 'sibling'))
      await writeFile(join(f.source, 'sibling/large.bin'), randomBytes(4 * 1024 * 1024))
      await writeFile(join(f.source, 'README.md'), 'Unrelated root file')
      const base = await commit(f.source)
      await git(f.source, 'push', f.bare, 'main')
      const unrelated = await git(f.bare, 'ls-tree', base, 'sibling', 'README.md')
      const turns = new EmbeddedTurnService(f.store, f.manager, new SettingsService(f.store), {
        runtime: { async run() { throw new Error('Unexpected agent invocation') } },
        checkpointer: saver, steeringStore: new KyselySteeringStore(f.db.shared),
      })
      const service = new PublicationService(f.store, f.manager, turns, f.hosting)
      const imported = []
      for (const owner of ['alice', 'bob']) {
        const repo = await f.store.registerRemote(owner, kind, (await f.store.gitConnection(owner, kind))!.id,
          { id: '10', fullName: 'org/repo', defaultBranch: 'main' })
        const story = await f.manager.createStory(owner, { sourceKind: kind, remoteRepoId: '10', repositoryId: repo.id,
          storySubdir: 'story', title: owner, importPin: { commit: base, branch: 'main' } })
        const [thread] = await f.store.listThreads(owner, story.id)
        const mount = await resolveSandboxMount(f.db.db, f.workspace, { ownerId: owner, threadId: thread!.id, mode: 'rw' })
        assert.equal(mount.storyRoot, join(thread!.worktreePath, 'story'))
        assert.equal(mount.subpath, `remotes/${owner}/${story.repositoryId}/worktrees/${thread!.id}/story`)
        await assert.rejects(resolveSandboxMount(f.db.db, f.workspace, { ownerId: owner === 'alice' ? 'bob' : 'alice', threadId: thread!.id, mode: 'rw' }), /Thread not found/)
        await assert.rejects(stat(join(mount.storyRoot, '.git')), { code: 'ENOENT' })
        await assert.rejects(stat(join(thread!.worktreePath, 'sibling')), { code: 'ENOENT' })
        await writeFile(join(thread!.worktreePath, 'story/creative-direction/harbor.md'), direction('Setting chosen by ' + owner + '.'))
        const head = await commit(thread!.worktreePath)
        imported.push({ owner, story, thread: thread!, head })
      }
      const alice = imported[0]!
      const linkedBefore = await service.publish({ ownerId: alice.owner, threadId: alice.thread.id }, { commitSha: alice.head, confirmProtectedCanon: true })
      assert.ok(linkedBefore.linked)
      await git(f.source, 'checkout', '-b', 'release')
      await writeFile(join(f.source, 'README.md'), 'New default')
      const release = await commit(f.source)
      await git(f.source, 'push', f.bare, 'release')
      f.setDefaultBranch('release')
      f.renameRepository('org/renamed')
      for (const { owner, story, thread, head } of imported) {
        const key = { ownerId: owner, threadId: thread.id }
        const preview = await service.preview(key)
        assert.equal(preview.targetBranch, 'main')
        assert.equal(preview.protection, 'checked')
        assert.deepEqual(preview.blockers, [])
        const result = await service.publish(key, { commitSha: head, confirmProtectedCanon: true })
        assert.equal(result.linked?.headSha, head)
        if (owner === 'alice') assert.equal(result.linked?.number, linkedBefore.linked.number)
        assert.equal(f.reviews.get(kind + ':' + thread.branchName)?.target, 'main')
        assert.equal(await git(f.bare, 'ls-tree', head, 'sibling', 'README.md'), unrelated)
        const cached = await git(story.repoPath, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)')
        const largeOid = await git(f.bare, 'rev-parse', base + ':sibling/large.bin')
        assert.ok(!cached.split('\n').includes(largeOid))
        assert.equal(await git(story.repoPath, 'remote', 'get-url', 'origin'), f.gitURL + '/org/renamed.git')
        assert.equal((await f.store.getStory(owner, story.id)).remoteFullName, 'org/renamed')
        const independent = await f.manager.createThread(owner, story.id, 'Independent')
        assert.equal(independent.baseSha, release)
        assert.equal(independent.publicationTargetBranch, 'release')
        assert.equal((await f.store.getThread(owner, thread.id)).publicationTargetBranch, 'main')
        assert.equal((await service.publish(key, { commitSha: head, confirmProtectedCanon: true })).linked?.number, result.linked?.number)
      }
      assert.notEqual(imported[0]!.thread.branchName, imported[1]!.thread.branchName)
      assert.equal(await git(f.bare, 'rev-parse', 'refs/heads/main'), base)
      // Git's ordinary merge machinery sees a conflict; Studio imposed no cross-owner collision gate.
      await assert.rejects(git(f.bare, 'merge-tree', '--write-tree', imported[0]!.head, imported[1]!.head), /merge-tree/)
      await git(f.bare, 'update-ref', '-d', 'refs/heads/main')
      for (const { owner, thread, head } of imported) {
        await assert.rejects(service.publish({ ownerId: owner, threadId: thread.id }, { commitSha: head, confirmProtectedCanon: true }), status(409))
        assert.equal((await f.store.getPublication(owner, thread.id))?.targetBranch, 'main')
        assert.equal(await git(f.bare, 'rev-parse', thread.branchName), head)
      }
    } catch (error) { if (error instanceof Response) throw new Error(await error.text()); throw error }
    finally { saver.db.close(); await f.close() }
  }
})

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
        await assert.rejects(turns.catalogLifecycle('alice', 'repository', story.repositoryId, 'archive'), /lifecycle operation|already running/)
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
      await assert.rejects(turns.catalogLifecycle('alice', 'story', story.id, 'archive'), /pending Publication/)
      await assert.rejects(turns.catalogLifecycle('alice', 'thread', key.threadId, 'delete'), /pending Publication/)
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
      // Confirmed deletion is local only, even when a remote review exists.
      await turns.catalogLifecycle('alice', 'repository', story.repositoryId, 'delete')
      await assert.rejects(stat(story.repoPath))
      assert.equal(await git(f.bare, 'rev-parse', thread!.branchName), externalHead)
      assert.equal(f.reviews.get(kind + ':' + thread!.branchName), review)
      assert.equal(review.open, true)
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
      const story = kind === 'github' ? invalidStory : await f.manager.createStory('alice', { sourceKind: kind, title: 'Empty baseline', remoteRepoId: '10', storySubdir: 'story' })
      const thread = kind === 'github' ? await f.manager.createThread('alice', story.id, 'Empty baseline') : (await f.store.listThreads('alice', story.id))[0]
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
      const repo = await f.store.registerRemote('alice', kind, (await f.store.gitConnection('alice', kind))!.id,
        { id: '10', fullName: 'org/repo', defaultBranch: 'main' })
      const story = await worker.repos.createStory('alice', { sourceKind: kind, title: kind, remoteRepoId: '10', storySubdir: 'story',
        repositoryId: repo.id, importPin: { commit: await git(f.bare, 'rev-parse', 'main'), branch: 'main' } })
      assert.deepEqual(story.importDiagnostics?.filter(d => d.severity === 'error'), [])
      const initial = (await f.store.listThreads('alice', story.id))[0]!
      const key = { ownerId: 'alice', threadId: initial.id }
      await assert.rejects(worker.inspector.catalog({ ...key, ownerId: 'bob' }), status(404))
      const next = await worker.repos.createThread('alice', story.id, 'New Thread')
      assert.equal(next.baseSha, initial.baseSha)
      const created = await worker.repos.createStory('alice', { sourceKind: kind, repositoryId: repo.id,
        remoteRepoId: '10', initialize: true, title: 'New private Story', storySubdir: 'new/private' })
      const privateThread = await worker.repos.createThread('alice', created.id, 'Independent')
      assert.equal(await git(privateThread.worktreePath, 'rev-parse', 'HEAD'), created.initializationSha)
      assert.equal(privateThread.baseSha, initial.baseSha)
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
      }, { ownerId: 'alice', connectionId: 'alice-' + kind, kind, repo: { id: '10', fullName: 'org/repo', defaultBranch: 'main' }, cloneURL: 'https://other.invalid/repo.git', token: f.token }), status(400))
    }
  } finally { await worker.close(); saver.db.close(); await f.close() }
})

test('registered remote Story initialization is private, preserves the upstream tree and uses retained unpublished baselines', async () => {
  const f = await fixture(true)
  try {
    for (const kind of ['github', 'gitlab'] as const) {
      const repo = await f.store.registerRemote('alice', kind, (await f.store.gitConnection('alice', kind))!.id,
        { id: '10', fullName: 'org/repo', defaultBranch: 'main' })
      const input = { sourceKind: kind, repositoryId: repo.id, remoteRepoId: '10', initialize: true, title: 'New', storySubdir: 'nested/new' }
      const upstream = await git(f.bare, 'rev-parse', 'refs/heads/main')
      await assert.rejects(f.manager.createStory('alice', { ...input, storySubdir: 'story' }), status(409))
      await assert.rejects(f.manager.createStory('alice', { ...input, storySubdir: 'story/record.md/new' }), status(400))
      const story = await f.manager.createStory('alice', input)
      const [main] = await f.store.listThreads('alice', story.id)
      const initialized = await git(main!.worktreePath, 'rev-parse', 'HEAD')
      assert.equal(story.initializationSha, initialized)
      assert.equal(story.initializationBaseSha, upstream)
      assert.equal(story.initializationTargetBranch, 'main')
      assert.equal(main!.baseSha, upstream)
      assert.notEqual(initialized, upstream)
      assert.equal(await git(story.repoPath, 'rev-parse', 'refs/noveltea/initializations/' + story.id), initialized)
      assert.equal(await git(main!.worktreePath, 'diff', '--name-only', upstream, initialized), 'nested/new/.gitkeep')
      assert.equal(await git(f.bare, 'rev-parse', 'refs/heads/main'), upstream)
      await assert.rejects(f.manager.createStory('alice', { ...input, storySubdir: 'nested' }), status(409))
      const offline = await f.manager.createThread('alice', story.id, 'Offline', null)
      assert.equal(await git(offline.worktreePath, 'rev-parse', 'HEAD'), initialized)
      assert.equal(offline.baseSha, upstream)
      assert.equal(offline.publicationTargetBranch, 'main')
      f.denyGit()
      const disconnected = await f.manager.createThread('alice', story.id, 'Transport offline')
      assert.equal(await git(disconnected.worktreePath, 'rev-parse', 'HEAD'), initialized)
      f.allowGit()
      await writeFile(join(main!.worktreePath, 'nested/new/record.md'), 'private')
      await commit(main!.worktreePath)
      const independent = await f.manager.createThread('alice', story.id, 'Independent')
      assert.equal(await git(independent.worktreePath, 'rev-parse', 'HEAD'), initialized)
      assert.equal(independent.baseSha, upstream)
      // A different owner can initialize the same path independently.
      const other = await f.store.registerRemote('bob', kind, (await f.store.gitConnection('bob', kind))!.id,
        { id: '10', fullName: 'org/repo', defaultBranch: 'main' })
      const bob = await f.manager.createStory('bob', { ...input, repositoryId: other.id })
      assert.notEqual(bob.repositoryId, story.repositoryId)
      assert.notEqual(bob.repoPath, story.repoPath)
    }
    await mkdir(join(f.source, 'nested/new/characters'), { recursive: true })
    await writeFile(join(f.source, 'nested/new/characters/test.md'), '---\nid: character_test\n---\n')
    const upstream = await commit(f.source)
    await git(f.source, 'push', f.bare, 'main')
    for (const story of await f.store.listStories('alice', f.workspace)) {
      const thread = await f.manager.createThread('alice', story.id, 'Published')
      assert.equal(thread.baseSha, upstream)
      assert.equal(await git(thread.worktreePath, 'rev-parse', 'HEAD'), upstream)
      assert.ok(story.initializationSha)
    }
  } catch (error) { if (error instanceof Response) throw new Error(await error.text()); throw error } finally { await f.close() }
})

test('GitHub and GitLab empty bootstrap is explicitly authorized, retained, and never includes Story files', async t => {
  const keys = ['STUDIO_GIT_AUTHOR_NAME', 'STUDIO_GIT_AUTHOR_EMAIL'] as const
  const previous = keys.map(key => process.env[key])
  t.after(() => keys.forEach((key, i) => { if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i] }))
  process.env.STUDIO_GIT_AUTHOR_NAME = 'Custom Studio'
  process.env.STUDIO_GIT_AUTHOR_EMAIL = 'author@example.test'
  for (const kind of ['github', 'gitlab'] as const) {
    const f = await fixture(true)
    try {
      await git(f.bare, 'update-ref', '-d', 'refs/heads/main')
      const repo = await f.store.registerRemote('alice', kind, (await f.store.gitConnection('alice', kind))!.id,
        { id: '10', fullName: 'org/repo', defaultBranch: 'main' })
      const input = { sourceKind: kind, repositoryId: repo.id, remoteRepoId: '10', initialize: true, title: 'New', storySubdir: 'nested/new' }
      await assert.rejects(f.manager.createStory('alice', input), status(409))
      assert.equal(await git(f.bare, 'show-ref').catch(() => ''), '')
      await git(f.bare, 'update-ref', 'refs/tags/only-tag', f.firstSha)
      await assert.rejects(f.manager.createStory('alice', { ...input, bootstrap: { consent: true } }), status(409))
      assert.equal(await git(f.bare, 'show-ref'), f.firstSha + ' refs/tags/only-tag')
      assert.equal(await f.store.bootstrapIntent('alice', repo.id), undefined)
      await git(f.bare, 'update-ref', '-d', 'refs/tags/only-tag')
      const story = await f.manager.createStory('alice', { ...input, bootstrap: { consent: true } })
      const intent = await f.store.bootstrapIntent('alice', repo.id)
      assert.equal(intent!.state, 'confirmed')
      assert.equal(intent!.observedSha, intent!.proposedSha)
      assert.equal(await git(f.bare, 'rev-parse', 'refs/heads/main'), intent!.proposedSha)
      assert.equal(await git(f.bare, 'ls-tree', '-r', 'refs/heads/main'), '')
      assert.equal(await git(story.repoPath, 'rev-parse', 'refs/noveltea/bootstrap/' + intent!.id), intent!.proposedSha)
      assert.equal(story.initializationBaseSha, intent!.proposedSha)
      assert.notEqual(story.initializationSha, intent!.proposedSha)
      const attribution = 'Custom Studio|author@example.test|Custom Studio|author@example.test'
      assert.equal(await git(f.bare, 'show', '-s', '--format=%an|%ae|%cn|%ce', intent!.proposedSha), attribution)
      assert.equal(await git(story.repoPath, 'show', '-s', '--format=%an|%ae|%cn|%ce', story.initializationSha!), attribution)
      const sibling = await f.manager.createStory('alice', { ...input, storySubdir: 'nested/sibling' })
      assert.equal(sibling.initializationBaseSha, intent!.proposedSha)
      assert.equal((await f.store.bootstrapIntent('alice', repo.id))!.id, intent!.id)
    } catch (error) { if (error instanceof Response) throw new Error(await error.text()); throw error } finally { await f.close() }
  }
})

test('bootstrap reconciles a lost push, rejects a concurrent winner, and requires abandonment before retrying a refused push', async () => {
  for (const kind of ['github', 'gitlab'] as const) for (const fault of ['lost', 'refused', 'race'] as const) {
    const f = await fixture(true)
    try {
      await git(f.bare, 'update-ref', '-d', 'refs/heads/main')
      const repo = await f.store.registerRemote('alice', kind, (await f.store.gitConnection('alice', kind))!.id,
        { id: '10', fullName: 'org/repo', defaultBranch: 'main' })
      const input = { sourceKind: kind, repositoryId: repo.id, remoteRepoId: '10', initialize: true, title: 'New', storySubdir: 'nested/new' }
      const confirmed = { ...input, bootstrap: { consent: true as const } }
      const pushes = () => f.requests.filter(path => path.endsWith('/git-receive-pack')).length
      f.faultNextPush(fault)
      await assert.rejects(f.manager.createStory('alice', confirmed), status(409))
      const first = (await f.store.bootstrapIntent('alice', repo.id))!
      assert.equal(first.state, fault === 'race' ? 'conflict' : 'uncertain')
      const attemptedPushes = pushes()
      assert.ok(attemptedPushes >= 1)
      assert.equal((await f.store.repositoryStories('alice', repo.id)).length, 0)
      f.allowGit()
      if (fault === 'refused') {
        await assert.rejects(f.manager.createStory('alice', confirmed), status(409))
        assert.equal(pushes(), attemptedPushes)
        await assert.rejects(f.manager.createStory('alice', { ...input, bootstrap: { consent: true, abandonUncertain: true } }), status(409))
        assert.equal((await f.store.bootstrapIntent('alice', repo.id))!.state, 'abandoned')
        const story = await f.manager.createStory('alice', confirmed)
        const next = (await f.store.bootstrapIntent('alice', repo.id))!
        assert.equal(next.state, 'confirmed')
        assert.notEqual(next.id, first.id)
        assert.equal(await git(story.repoPath, 'rev-parse', 'refs/noveltea/bootstrap/' + first.id), first.proposedSha)
        assert.ok(pushes() > attemptedPushes)
      } else {
        const story = await f.manager.createStory('alice', input)
        const next = (await f.store.bootstrapIntent('alice', repo.id))!
        assert.equal(next.id, first.id)
        assert.equal(next.state, fault === 'race' ? 'conflict' : 'confirmed')
        assert.equal(story.initializationBaseSha, fault === 'race' ? f.firstSha : first.proposedSha)
        assert.equal(await git(f.bare, 'rev-parse', 'main'), story.initializationBaseSha)
        assert.equal(pushes(), attemptedPushes)
      }
    } catch (error) { if (error instanceof Response) throw new Error(await error.text()); throw error } finally { await f.close() }
  }
})

test('new remote Stories validate native Markdown and publish drafts against the real upstream baseline', async () => {
  const f = await fixture(true)
  const saver = SqliteSaver.fromConnString(':memory:')
  const turns = new EmbeddedTurnService(f.store, f.manager, new SettingsService(f.store), {
    runtime: { async run() { throw new Error('Unexpected agent invocation') } },
    checkpointer: saver, steeringStore: new KyselySteeringStore(f.db.shared),
  })
  const publication = new PublicationService(f.store, f.manager, turns, f.hosting, f.providerFor)
  try {
    for (const kind of ['github', 'gitlab'] as const) {
      const heads: string[] = []
      for (const owner of ['alice', 'bob']) {
        const repo = await f.store.registerRemote(owner, kind, (await f.store.gitConnection(owner, kind))!.id,
          { id: '10', fullName: 'org/repo', defaultBranch: 'main' })
        const story = await f.manager.createStory(owner, { sourceKind: kind, repositoryId: repo.id,
          remoteRepoId: '10', initialize: true, title: 'New', storySubdir: 'new-story' })
        const thread = (await f.store.listThreads(owner, story.id))[0]!
        const path = join(thread.worktreePath, 'new-story/creative-direction')
        await mkdir(path)
        await writeFile(join(path, 'harbor.md'), direction(owner === 'alice' ? 'Set on Mars.' : 'Set on Venus.'))
        const head = await commit(thread.worktreePath)
        const key = { ownerId: owner, threadId: thread.id }
        const preview = await publication.preview(key)
        assert.equal(preview.protection, 'checked')
        assert.deepEqual(preview.blockers, [])
        const published = await publication.publish(key, { commitSha: head, confirmProtectedCanon: true })
        assert.equal(published.linked?.headSha, head)
        assert.equal(await git(f.bare, 'rev-parse', 'main'), f.firstSha)
        assert.equal(await git(f.bare, 'show', head + ':story/record.md'), 'initial')
        heads.push(head)
      }
      await assert.rejects(git(f.bare, 'merge-tree', '--write-tree', ...heads))
    }
  } finally { saver.db.close(); await f.close() }
})


const pgUrl = process.env.NT_TEST_PG_URL ?? process.env.DATABASE_URL
test('PostgreSQL persists owner-scoped bootstrap and initialization through ambiguous push recovery', { skip: !pgUrl }, async () => {
  for (const kind of ['github', 'gitlab'] as const) await withDisposablePostgres(pgUrl!, async options => {
    const f = await fixture(true, options)
    try {
      await git(f.bare, 'update-ref', '-d', 'refs/heads/main')
      const repo = await f.store.registerRemote('alice', kind, (await f.store.gitConnection('alice', kind))!.id,
        { id: '10', fullName: 'org/repo', defaultBranch: 'main' })
      const input = { sourceKind: kind, repositoryId: repo.id, remoteRepoId: '10', initialize: true, title: 'New', storySubdir: 'nested/new' }
      f.faultNextPush('lost')
      await assert.rejects(f.manager.createStory('alice', { ...input, bootstrap: { consent: true } }), status(409))
      const uncertain = (await f.store.bootstrapIntent('alice', repo.id))!
      assert.equal(uncertain.state, 'uncertain')
      assert.equal(await f.store.bootstrapIntent('bob', repo.id), undefined)
      assert.equal((await f.store.repositoryStories('alice', repo.id)).length, 0)
      f.allowGit()
      const reopened = new StoryRepoManager(new StudioStore(f.db.shared), join(f.dir, 'data'), 'oauth', f.hosting,
        { workspaceDir: f.workspace, sandbox: true })
      const story = await reopened.createStory('alice', input)
      const intent = (await f.store.bootstrapIntent('alice', repo.id))!
      assert.equal(intent.id, uncertain.id)
      assert.equal(intent.state, 'confirmed')
      assert.equal(story.initializationBaseSha, intent.proposedSha)
      const thread = await reopened.createThread('alice', story.id, 'Offline', null)
      assert.equal(await git(thread.worktreePath, 'rev-parse', 'HEAD'), story.initializationSha)
      assert.equal(thread.baseSha, intent.proposedSha)
      await assert.rejects(reopened.createStory('alice', { ...input, storySubdir: 'nested' }), status(409))
    } finally { await f.close() }
  })
})
