import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, writeFile, readFile, lstat } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { gitHostFixture } from './git-host-fixture'
import { openCurrentTestDatabase as openMigratedDatabase, seedGitConnections } from './current-schema-fixture'
import { StudioStore } from '../src/db/studio-store'
import { StoryRepoManager } from '../src/lib/story-repo.server'
import { GitHosting } from '../src/lib/git-hosting.server'
import { openThreadWorktree } from '../../../packages/engine/src/thread-worktree'
import { diskBytes } from '../src/lib/remote-cache.server'

const git = async (cwd: string, ...args: string[]) => (await promisify(execFile)('git', args, { cwd, env: { ...process.env, GIT_ALLOW_PROTOCOL: '' } })).stdout.trim()
const missing = (path: string) => assert.rejects(lstat(path), { code: 'ENOENT' })

test('smart HTTP acquisition retains Story objects without downloading unrelated monorepo blobs', async t => {
  const f = await gitHostFixture(true)
  const db = await openMigratedDatabase({ backend: 'sqlite', path: ':memory:' })
  try {
    await git(f.bare, 'config', 'uploadpack.allowFilter', 'true')
    await git(f.bare, 'config', 'uploadpack.allowAnySHA1InWant', 'true')
    const unrelated = randomBytes(4 * 1024 * 1024)
    await writeFile(join(f.source, 'large.bin'), unrelated)
    await mkdir(join(f.source, 'nested', 'story[1]'), { recursive: true })
    await mkdir(join(f.source, 'nested', 'story1'), { recursive: true })
    await writeFile(join(f.source, 'nested', 'story[1]', 'record.md'), 'selected')
    await writeFile(join(f.source, 'nested', 'story1', 'record.md'), 'not selected')
    await git(f.source, 'update-index', '--add', '--cacheinfo', '160000,' + f.firstSha + ',unrelated-submodule')
    await git(f.source, 'add', 'large.bin', 'nested')
    await git(f.source, '-c', 'user.name=Test', '-c', 'user.email=test@local.invalid', 'commit', '-m', 'Monorepo')
    await promisify(execFile)('git', ['push', f.bare, 'main'], { cwd: f.source })
    const unrelatedOid = await git(f.source, 'rev-parse', 'HEAD:large.bin')
    const selectedOid = await git(f.source, 'rev-parse', 'HEAD:nested/story[1]/record.md')
    const store = new StudioStore(db.shared)
    await store.ensureUser({ id: 'alice', name: 'Alice', email: 'alice@local.invalid', role: 'author' })
    await seedGitConnections(db.db, 'alice')
    const manager = new StoryRepoManager(store, join(f.dir, 'data'), 'oauth', new GitHosting(f.providers, async () => f.token), { workspaceDir: f.workspace, sandbox: true })
    const story = await manager.createStory('alice', { sourceKind: 'github', remoteRepoId: '10', storySubdir: 'nested/story[1]', title: 'Story' })
    const [thread] = await store.listThreads('alice', story.id)
    assert.equal(await readFile(join(thread!.worktreePath, 'nested', 'story[1]', 'record.md'), 'utf8'), 'selected')
    await missing(join(thread!.worktreePath, 'large.bin'))
    await missing(join(thread!.worktreePath, 'nested', 'story1'))
    await missing(join(thread!.worktreePath, 'story'))
    const objects = await git(story.repoPath, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)')
    assert.ok(objects.split('\n').includes(selectedOid))
    assert.ok(!objects.split('\n').includes(unrelatedOid))
    assert.equal(await git(story.repoPath, 'rev-parse', '--is-shallow-repository'), 'true')
    const initialDiskBytes = await diskBytes(story.repoPath)
    const uploadBytes = () => f.transfers.filter(x => x.service === 'git-upload-pack').reduce((sum, x) => sum + x.bytes, 0)
    const initialTransferBytes = uploadBytes()
    assert.ok(initialDiskBytes < unrelated.length)
    assert.ok(initialTransferBytes > 0 && initialTransferBytes < unrelated.length, 'Initial smart HTTP response bytes must exclude the unrelated incompressible blob')
    await missing(join(thread!.worktreePath, 'unrelated-submodule'))
    await git(f.source, '-c', 'user.name=Test', '-c', 'user.email=test@local.invalid', 'commit', '--allow-empty', '-m', 'Intermediate')
    await writeFile(join(f.source, 'nested', 'story[1]', 'record.md'), 'updated')
    await git(f.source, 'add', 'nested')
    await git(f.source, '-c', 'user.name=Test', '-c', 'user.email=test@local.invalid', 'commit', '-m', 'Refresh')
    await promisify(execFile)('git', ['push', f.bare, 'main'], { cwd: f.source })
    const updated = await manager.createThread('alice', story.id, 'Updated')
    assert.equal(await readFile(join(updated.worktreePath, 'nested', 'story[1]', 'record.md'), 'utf8'), 'updated')
    assert.equal(await readFile(join(thread!.worktreePath, 'nested', 'story[1]', 'record.md'), 'utf8'), 'selected')
    await missing(join(updated.worktreePath, 'large.bin'))
    await git(story.repoPath, 'merge-base', '--is-ancestor', thread!.baseSha!, updated.baseSha!)
    const refreshedObjects = await git(story.repoPath, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)')
    assert.ok(refreshedObjects.split('\n').includes(selectedOid))
    assert.ok(!refreshedObjects.split('\n').includes(unrelatedOid))
    const refreshedTransferBytes = uploadBytes()
    assert.ok(refreshedTransferBytes >= initialTransferBytes && refreshedTransferBytes < unrelated.length)
    f.denyGit()
    const forkRoot = join(f.workspace, 'fork')
    const wt = await openThreadWorktree(join(thread!.worktreePath, 'nested', 'story[1]'))
    const fork = await wt.forkWorktree({ targetStoryRoot: join(forkRoot, 'nested', 'story[1]'), targetBranch: 'studio/test-fork', commitSha: thread!.baseSha!, targetThreadId: 'test-fork' })
    try {
      assert.equal(await readFile(join(fork.storyRoot, 'record.md'), 'utf8'), 'selected')
      await missing(join(forkRoot, 'large.bin'))
      await missing(join(forkRoot, 'nested', 'story1'))
    } finally { await fork.rollback() }
    assert.equal(uploadBytes(), refreshedTransferBytes, 'Offline fork must not request any more object data')
    t.diagnostic(JSON.stringify({ unrelatedBlobBytes: unrelated.length, initialDiskBytes, initialTransferBytes, refreshedTransferBytes, offlineForkTransferBytes: uploadBytes() - refreshedTransferBytes }))
  } catch (e) { if (e instanceof Response) throw new Error(await e.text()); throw e } finally { await db.shared.close(); await f.close() }
})

test('non-filtering HTTP remotes fail before requesting an object pack', async () => {
  const f = await gitHostFixture(true)
  const db = await openMigratedDatabase({ backend: 'sqlite', path: ':memory:' })
  try {
    await git(f.bare, 'config', 'uploadpack.allowFilter', 'false')
    const store = new StudioStore(db.shared)
    await store.ensureUser({ id: 'alice', name: 'Alice', email: 'alice@local.invalid', role: 'author' })
    await seedGitConnections(db.db, 'alice')
    const manager = new StoryRepoManager(store, join(f.dir, 'data'), 'oauth', new GitHosting(f.providers, async () => f.token), { workspaceDir: f.workspace, sandbox: true })
    await assert.rejects(manager.createStory('alice', { sourceKind: 'github', remoteRepoId: '10', storySubdir: 'story', title: 'Story' }), (err: unknown) => err instanceof Response && err.status === 409)
    assert.equal((await store.listStories('alice')).length, 0)
    assert.equal(f.requests.filter(r => r.endsWith('/git-upload-pack')).length, 1)
  } finally { await db.shared.close(); await f.close() }
})

test('one Repository store per owner supports non-overlapping Stories and rejects aliases', async () => {
  const f = await gitHostFixture(true)
  const db = await openMigratedDatabase({ backend: 'sqlite', path: ':memory:' })
  try {
    await mkdir(join(f.source, 'other-story'))
    await writeFile(join(f.source, 'other-story', 'record.md'), 'sibling')
    await git(f.source, 'add', 'other-story')
    await git(f.source, '-c', 'user.name=Test', '-c', 'user.email=test@local.invalid', 'commit', '-m', 'Sibling')
    await promisify(execFile)('git', ['push', f.bare, 'main'], { cwd: f.source })
    const store = new StudioStore(db.shared)
    for (const id of ['alice','bob']) { await store.ensureUser({ id, name: id, email: id + '@local.invalid', role: 'author' }); await seedGitConnections(db.db, id) }
    const hosting = new GitHosting(f.providers, async () => f.token)
    const manager = new StoryRepoManager(store, join(f.dir, 'data'), 'oauth', hosting, { workspaceDir: f.workspace, sandbox: true })
    const create = (owner: string, subdir: string) => manager.createStory(owner, { sourceKind: 'github', remoteRepoId: '10', storySubdir: subdir, title: subdir })
    const [a, b] = await Promise.all([create('alice', 'story'), create('alice', 'other-story')])
    const c = await create('bob', 'story')
    assert.notEqual(a.id, b.id)
    assert.equal(a.repositoryId, b.repositoryId)
    assert.equal(a.repoPath, b.repoPath)
    assert.notEqual(a.repositoryId, c.repositoryId)
    assert.notEqual(a.repoPath, c.repoPath)
    assert.equal((await db.db.selectFrom('repositories').selectAll().execute()).length, 2)
    const [at] = await store.listThreads('alice', a.id)
    const [bt] = await store.listThreads('alice', b.id)
    assert.equal(await git(at!.worktreePath, 'rev-parse', '--path-format=absolute', '--git-common-dir'), await git(bt!.worktreePath, 'rev-parse', '--path-format=absolute', '--git-common-dir'))
    await missing(join(at!.worktreePath, 'other-story'))
    await missing(join(bt!.worktreePath, 'story'))
    await assert.rejects(create('alice', 'story'), /overlap/)
    await assert.rejects(create('alice', 'story/nested'), /overlap/)
    await assert.rejects(manager.resolveThread('bob', at!.id))
    f.denyGit()
    assert.equal((await manager.resolveThread('alice', at!.id)).storyRoot, join(at!.worktreePath, 'story'))
    assert.equal((await manager.resolveThread('alice', bt!.id)).storyRoot, join(bt!.worktreePath, 'other-story'))
  } finally { await db.shared.close(); await f.close() }
})
