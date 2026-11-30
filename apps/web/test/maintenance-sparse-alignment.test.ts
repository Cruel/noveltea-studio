import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, mkdir, rm, writeFile, readFile, lstat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { openCurrentTestDatabase } from './current-schema-fixture'
import { StudioStore } from '../src/db/studio-store'
import { StoryRepoManager } from '../src/lib/story-repo.server'
import { alignRetainedSparseWorktrees } from '../src/db/maintenance/sparse-alignment'

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
test('offline sparse alignment preserves dirty in-Story index/files and rejects dirty outside state before mutation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'studio-align-sparse-'))
  const repo = join(root, 'repo'), workspace = join(root, 'workspace')
  const db = await openCurrentTestDatabase({ backend: 'sqlite', path: ':memory:' })
  try {
    await mkdir(join(repo, 'story'), { recursive: true })
    git(repo, 'init', '-b', 'main')
    await writeFile(join(repo, 'story', 'record.md'), 'initial')
    await writeFile(join(repo, 'outside.md'), 'outside')
    git(repo, 'add', '.')
    git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@local.invalid', 'commit', '-m', 'Base')
    const store = new StudioStore(db.shared)
    await store.ensureUser({ id: 'alice', name: 'Alice', email: 'alice@local.invalid', role: 'author' })
    const manager = new StoryRepoManager(store, join(root, 'data'), 'local', undefined, { workspaceDir: workspace })
    const story = await manager.createStory('alice', { sourceKind: 'local', repoPath: repo, storySubdir: 'story', title: 'Story' })
    const [thread] = await store.listThreads('alice', story.id)
    const wt = thread!.worktreePath
    await writeFile(join(wt, 'story', 'record.md'), 'staged')
    git(wt, 'add', 'story')
    await writeFile(join(wt, 'story', 'record.md'), 'unstaged')
    await writeFile(join(wt, 'story', 'new.md'), 'untracked')
    await writeFile(join(wt, 'outside.md'), 'dirty outside')
    await assert.rejects(alignRetainedSparseWorktrees(db.db, workspace), /outside-Story dirty/)
    assert.equal(await readFile(join(wt, 'outside.md'), 'utf8'), 'dirty outside')
    await writeFile(join(wt, 'outside.md'), 'outside')
    const index = git(wt, 'ls-files', '--stage')
    const status = git(wt, 'status', '--porcelain')
    const sha = git(wt, 'rev-parse', 'HEAD')
    const evidence = await alignRetainedSparseWorktrees(db.db, workspace)
    assert.equal(evidence[0]?.threadId, thread!.id)
    assert.equal(git(wt, 'ls-files', '--stage'), index)
    assert.equal(git(wt, 'status', '--porcelain'), status)
    assert.equal(git(wt, 'rev-parse', 'HEAD'), sha)
    assert.equal(await readFile(join(wt, 'story', 'record.md'), 'utf8'), 'unstaged')
    assert.equal(await readFile(join(wt, 'story', 'new.md'), 'utf8'), 'untracked')
    await assert.rejects(lstat(join(wt, 'outside.md')), { code: 'ENOENT' })
    assert.equal((await manager.resolveThread('alice', thread!.id)).storyRoot, join(wt, 'story'))
  } finally { await db.shared.close(); await rm(root, { recursive: true, force: true }) }
})
