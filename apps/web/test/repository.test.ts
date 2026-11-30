import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, rm, writeFile, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openCurrentTestDatabase as openMigratedDatabase } from './current-schema-fixture'
import { StudioStore } from '../src/db/studio-store'
import { requireUser } from '../src/lib/session.server'
import { StoryRepoManager } from '../src/lib/story-repo.server'

const git = async (cwd: string, ...args: string[]) => (await promisify(execFile)('git', args, { cwd })).stdout.trim()

test('managed and connected Stories have independent Thread worktrees and preserve the primary checkout', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-repo-'))
  const connection = await openMigratedDatabase({ backend: 'sqlite', path: ':memory:' })
  try {
    const store = new StudioStore(connection.shared)
    const user = await requireUser(store)
    const manager = new StoryRepoManager(store, join(dir, 'data'))
    const managed = await manager.createStory(user.id, { title: 'Managed', sourceKind: 'managed' })
    assert.equal(await git(managed.repoPath, 'branch', '--show-current'), 'main')
    assert.equal(await git(managed.repoPath, 'status', '--porcelain'), '')
    const [initial] = await store.listThreads(user.id, managed.id)
    assert.ok(initial)
    assert.equal(await git(initial.worktreePath, 'branch', '--show-current'), initial.branchName)
    assert.equal((await manager.resolveThread(user.id, initial.id)).storyRoot, join(initial.worktreePath, "story"))
    const other = await store.ensureUser({ id: 'other', name: 'Other', email: 'other@local.invalid', role: 'author' })
    await assert.rejects(manager.resolveThread(other.id, initial.id))
    await assert.rejects(manager.createThread(other.id, managed.id, 'Unauthorized'))
    await assert.rejects(manager.removeThreadWorktree(other.id, initial.id))
    await assert.rejects(manager.createStory(other.id, { title: 'Unauthorized', sourceKind: 'local', repoPath: managed.repoPath }))

    const local = join(dir, 'local')
    await mkdir(join(local, 'story'), { recursive: true })
    await git(local, 'init', '-b', 'main')
    await writeFile(join(local, 'story', 'record.md'), 'original')
    await git(local, 'add', '.')
    await git(local, '-c', 'user.name=Test', '-c', 'user.email=test@local.invalid', 'commit', '-m', 'Initial')
    await writeFile(join(local, 'story', 'record.md'), 'dirty primary')
    for (const storySubdir of ['story']) {
      const story = await manager.createStory(user.id, { title: 'Local', sourceKind: 'local', repoPath: local, storySubdir })
      assert.equal(story.storySubdir, storySubdir)
      const thread = await manager.createThread(user.id, story.id, 'Alternate')
      assert.equal(await readFile(join(thread.worktreePath, 'story', 'record.md'), 'utf8'), 'original')
      assert.equal((await manager.resolveThread(user.id, thread.id)).storyRoot, join(thread.worktreePath, storySubdir))
      await manager.archiveThread(user.id, thread.id)
      assert.equal(await git(thread.worktreePath, 'branch', '--show-current'), thread.branchName)
      await writeFile(join(thread.worktreePath, 'story', 'record.md'), 'changed')
      await assert.rejects(manager.removeThreadWorktree(user.id, thread.id))
      await git(thread.worktreePath, 'add', '.')
      await git(thread.worktreePath, '-c', 'user.name=Test', '-c', 'user.email=test@local.invalid', 'commit', '-m', 'Change')
      const sha = await git(thread.worktreePath, 'rev-parse', 'HEAD')
      await store.appendMessage(user.id, { id: thread.id + '-message', threadId: thread.id, kind: 'system_notice', body: 'hello', payloadJson: null, commitSha: sha })
      await store.enqueueSteering(user.id, { id: thread.id + '-steer', threadId: thread.id, message: 'later' })
      await manager.removeThreadWorktree(user.id, thread.id)
      await store.deleteThread(user.id, thread.id)
      await assert.rejects(stat(thread.worktreePath))
      assert.equal(await git(local, 'rev-parse', thread.branchName), sha)
      assert.deepEqual(await store.listMessages(user.id, thread.id), [])
      assert.deepEqual(await store.listSteering(user.id, thread.id), [])
      assert.equal(await readFile(join(local, 'story', 'record.md'), 'utf8'), 'dirty primary')
      assert.equal(await git(local, 'branch', '--show-current'), 'main')
    }
    await assert.rejects(manager.createStory(user.id, { title: 'Overlapping root', sourceKind: 'local', repoPath: local, storySubdir: '' }), /overlap/)
    await assert.rejects(manager.createStory(user.id, { title: 'Invalid', sourceKind: 'local', repoPath: local, storySubdir: '../' }))
  } finally {
    await connection.shared.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('new managed and local Stories retain private initialization commits and reject occupied or overlapping paths', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-init-'))
  const connection = await openMigratedDatabase({ backend: 'sqlite', path: ':memory:' })
  try {
    const store = new StudioStore(connection.shared)
    const user = await requireUser(store)
    const manager = new StoryRepoManager(store, join(dir, 'data'))
    const first = await manager.createStory(user.id, { title: 'First', sourceKind: 'managed', storySubdir: 'stories/first' })
    const second = await manager.createStory(user.id, { title: 'Second', sourceKind: 'managed', repositoryId: first.repositoryId, storySubdir: 'stories/second' })
    assert.equal(first.repoPath, second.repoPath)
    assert.equal(await git(first.repoPath, 'ls-tree', '-r', 'HEAD'), '')
    const main = (await store.listThreads(user.id, second.id))[0]!
    assert.equal(await git(main.worktreePath, 'rev-parse', 'HEAD'), second.initializationSha)
    const alternate = await manager.createThread(user.id, second.id, 'Alternate')
    assert.equal(await git(alternate.worktreePath, 'rev-parse', 'HEAD'), second.initializationSha)
    const competing = await Promise.allSettled(['stories/third', 'stories/third/nested'].map(storySubdir =>
      manager.createStory(user.id, { title: 'Competing', sourceKind: 'managed', repositoryId: first.repositoryId, storySubdir })))
    assert.equal(competing.filter(result => result.status === 'fulfilled').length, 1)
    const beforeRefs = await git(first.repoPath, 'for-each-ref', '--format=%(refname) %(objectname)')
    const beforeWorktrees = await git(first.repoPath, 'worktree', 'list', '--porcelain')
    const failure = t.mock.method(store, 'createStory', async () => { throw new Error('Simulated database failure') })
    try {
      await assert.rejects(manager.createStory(user.id, { title: 'Retry', sourceKind: 'managed', repositoryId: first.repositoryId, storySubdir: 'retry' }), /Simulated database failure/)
    } finally { failure.mock.restore() }
    assert.equal(await git(first.repoPath, 'for-each-ref', '--format=%(refname) %(objectname)'), beforeRefs)
    assert.equal(await git(first.repoPath, 'worktree', 'list', '--porcelain'), beforeWorktrees)
    const recovered = await manager.createStory(user.id, { title: 'Retry', sourceKind: 'managed', repositoryId: first.repositoryId, storySubdir: 'retry' })
    assert.ok(recovered.initializationSha)
    const local = join(dir, 'local')
    await mkdir(join(local, 'occupied'), { recursive: true })
    await git(local, 'init', '-b', 'main')
    await writeFile(join(local, 'occupied/file.txt'), 'untouched')
    await git(local, 'add', '.')
    await git(local, '-c', 'user.name=Test', '-c', 'user.email=test@local.invalid', 'commit', '-m', 'Initial')
    const base = await git(local, 'rev-parse', 'HEAD')
    await mkdir(join(local, 'untracked'))
    await writeFile(join(local, 'untracked/file.txt'), 'local data')
    const registered = await manager.registerLocalRepository(user.id, local)
    const input = { title: 'Local', sourceKind: 'local' as const, repoPath: local, repositoryId: registered.id, initialize: true }
    for (const storySubdir of ['occupied', 'untracked', 'occupied/file.txt/nested', '../unsafe', ''])
      await assert.rejects(manager.createStory(user.id, { ...input, storySubdir }))
    const initialized = await manager.createStory(user.id, { ...input, storySubdir: 'nested/story' })
    assert.equal(await git(local, 'rev-parse', 'HEAD'), base)
    assert.equal(await readFile(join(local, 'untracked/file.txt'), 'utf8'), 'local data')
    const thread = await manager.createThread(user.id, initialized.id, 'Alternate')
    assert.equal(await git(thread.worktreePath, 'rev-parse', 'HEAD'), initialized.initializationSha)
    assert.equal(await git(local, 'rev-parse', 'refs/noveltea/initializations/' + initialized.id), initialized.initializationSha)
  } finally { await connection.shared.close(); await rm(dir, { recursive: true, force: true }) }
})
