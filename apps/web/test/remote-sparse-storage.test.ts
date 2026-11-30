import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, writeFile, readFile, lstat } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { gitHostFixture } from './git-host-fixture'
import { openMigratedDatabase } from '../src/db/migrations'
import { StudioStore } from '../src/db/studio-store'
import { StoryRepoManager } from '../src/lib/story-repo.server'
import { GitHosting } from '../src/lib/git-hosting.server'
import { openThreadWorktree } from '../../../packages/engine/src/thread-worktree'
import { diskBytes } from '../src/lib/remote-cache.server'

const git = async (cwd: string, ...args: string[]) => (await promisify(execFile)('git', args, { cwd, env: { ...process.env, GIT_ALLOW_PROTOCOL: '' } })).stdout.trim()
const missing = (path: string) => assert.rejects(lstat(path), { code: 'ENOENT' })

test('smart HTTP acquisition retains Story objects without downloading unrelated monorepo blobs', async () => {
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
    assert.ok(await diskBytes(story.repoPath) < unrelated.length)
    await missing(join(thread!.worktreePath, 'unrelated-submodule'))
    await writeFile(join(f.source, 'nested', 'story[1]', 'record.md'), 'updated')
    await git(f.source, 'add', 'nested')
    await git(f.source, '-c', 'user.name=Test', '-c', 'user.email=test@local.invalid', 'commit', '-m', 'Refresh')
    await promisify(execFile)('git', ['push', f.bare, 'main'], { cwd: f.source })
    const updated = await manager.createThread('alice', story.id, 'Updated')
    assert.equal(await readFile(join(updated.worktreePath, 'nested', 'story[1]', 'record.md'), 'utf8'), 'updated')
    assert.equal(await readFile(join(thread!.worktreePath, 'nested', 'story[1]', 'record.md'), 'utf8'), 'selected')
    await missing(join(updated.worktreePath, 'large.bin'))
    const refreshedObjects = await git(story.repoPath, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)')
    assert.ok(refreshedObjects.split('\n').includes(selectedOid))
    assert.ok(!refreshedObjects.split('\n').includes(unrelatedOid))
    f.denyGit()
    const forkRoot = join(f.workspace, 'fork')
    const wt = await openThreadWorktree(join(thread!.worktreePath, 'nested', 'story[1]'))
    const fork = await wt.forkWorktree({ targetStoryRoot: join(forkRoot, 'nested', 'story[1]'), targetBranch: 'studio/test-fork', commitSha: thread!.baseSha!, targetThreadId: 'test-fork' })
    try {
      assert.equal(await readFile(join(fork.storyRoot, 'record.md'), 'utf8'), 'selected')
      await missing(join(forkRoot, 'large.bin'))
      await missing(join(forkRoot, 'nested', 'story1'))
    } finally { await fork.rollback() }
  } catch (e) { if (e instanceof Response) throw new Error(await e.text()); throw e } finally { await db.shared.close(); await f.close() }
})

test('non-filtering HTTP remotes fail before requesting an object pack', async () => {
  const f = await gitHostFixture(true)
  const db = await openMigratedDatabase({ backend: 'sqlite', path: ':memory:' })
  try {
    await git(f.bare, 'config', 'uploadpack.allowFilter', 'false')
    const store = new StudioStore(db.shared)
    await store.ensureUser({ id: 'alice', name: 'Alice', email: 'alice@local.invalid', role: 'author' })
    const manager = new StoryRepoManager(store, join(f.dir, 'data'), 'oauth', new GitHosting(f.providers, async () => f.token), { workspaceDir: f.workspace, sandbox: true })
    await assert.rejects(manager.createStory('alice', { sourceKind: 'github', remoteRepoId: '10', storySubdir: 'story', title: 'Story' }), (err: unknown) => err instanceof Response && err.status === 409)
    assert.equal((await store.listStories('alice')).length, 0)
    assert.equal(f.requests.filter(r => r.endsWith('/git-upload-pack')).length, 1)
  } finally { await db.shared.close(); await f.close() }
})
