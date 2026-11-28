import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, rm, writeFile, symlink, readFile, cp } from 'node:fs/promises'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { openMigratedDatabase } from '../src/db/migrations'
import { StudioStore } from '../src/db/studio-store'
import { StoryRepoManager } from '../src/lib/story-repo.server'
import { StoryInspectorService } from '../src/lib/story-inspector.server'
import type { ThreadInspection } from '@noveltea/engine'

const git = async (cwd: string, ...args: string[]) => (await promisify(execFile)('git', args, { cwd })).stdout.trim()
const commit = async (cwd: string, subject: string) => {
  await git(cwd, 'add', '.')
  await git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@local.invalid', 'commit', '-m', subject)
  return git(cwd, 'rev-parse', 'HEAD')
}
const record = (title: string) => `---
schema: '0.1'
type: character
id: character.ada
title: ${title}
status: draft
decisions: []
motivation: Protect the harbor.
initial_knowledge: []
---
# ${title}
`

test('owner-scoped inspector reads immutable draft and committed Story trees, never mutable or sibling files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-inspector-test-'))
  const connection = await openMigratedDatabase({ backend: 'sqlite', path: ':memory:' })
  try {
    const store = new StudioStore(connection.shared)
    const owner = await store.ensureUser({ id: 'owner', name: 'Owner', email: 'owner@local.invalid', role: 'author' })
    const other = await store.ensureUser({ id: 'other', name: 'Other', email: 'other@local.invalid', role: 'author' })
    const repos = new StoryRepoManager(store, join(dir, 'data'))
    for (const subdir of ['', 'story']) {
      const repo = join(dir, subdir || 'root')
      await mkdir(repo)
      await git(repo, 'init', '-b', 'main')
      const root = join(repo, subdir)
      await mkdir(join(root, 'characters'), { recursive: true })
      await writeFile(join(root, 'characters/ada.md'), record('Ada'))
      if (subdir) await writeFile(join(repo, 'sibling.md'), 'Private sibling')
      await symlink('/etc/passwd', join(root, 'characters/secret.md'))
      const base = await commit(repo, 'Base')
      const story = await repos.createStory(owner.id, { title: 'Story', sourceKind: 'local', repoPath: repo, storySubdir: subdir })
      const [thread] = await store.listThreads(owner.id, story.id)
      const key = { ownerId: owner.id, threadId: thread!.id }
      const worktree = thread!.worktreePath
      let inspection: ThreadInspection | null = null
      const inspector = new StoryInspectorService(repos, async () => inspection)
      assert.equal((await inspector.file(key, 'characters/ada.md')).markdown, record('Ada'))
      await assert.rejects(inspector.file(key, 'characters/secret.md'))
      await assert.rejects(inspector.file(key, '../sibling.md'))
      await assert.rejects(inspector.file({ ...key, ownerId: other.id }, 'characters/ada.md'))
      if (subdir) await assert.rejects(inspector.file(key, 'sibling.md'))
      const workfile = join(worktree, subdir, 'characters/ada.md')
      await writeFile(workfile, record('Staged Ada'))
      const draft = await commit(worktree, 'Draft')
      await git(worktree, 'reset', '--hard', base)
      await writeFile(workfile, record('Uncommitted Ada'))
      inspection = { commitSha: base, draftSha: draft, status: 'paused', activeUnits: [] } as unknown as ThreadInspection
      assert.equal((await inspector.file(key, 'characters/ada.md')).markdown, record('Staged Ada'))
      const diff = await inspector.diff(key)
      assert.equal(diff.base, base)
      assert.equal(diff.revision, draft)
      assert.deepEqual(diff.files.map(f => f.path), ['characters/ada.md'])
      assert.match(diff.files[0]!.patch, /\+title: Staged Ada/)
      assert.equal(await readFile(workfile, 'utf8'), record('Uncommitted Ada'))
      assert.match((await inspector.diff(key, base)).files[0]!.patch, /\+schema:/)
      inspection = null
      await assert.rejects(inspector.diff(key, draft), /not in this Thread history/)
      inspection = { commitSha: base, draftSha: null, status: 'completed', activeUnits: [],
        checkpoints: [{ checkpointId: 'saved', draftSha: draft, commitSha: base, createdAt: null }] } as unknown as ThreadInspection
      assert.deepEqual(await inspector.checkpoints(key), [{ checkpointId: 'saved', draftSha: draft, commitSha: base, createdAt: null }])
      await assert.rejects(inspector.checkpoints({ ...key, ownerId: other.id }))
      assert.equal((await inspector.diff(key, draft)).base, base)
      assert.equal((await inspector.file(key, 'characters/ada.md', draft)).markdown, record('Staged Ada'))
      inspection = null
      await assert.rejects(inspector.file(key, 'characters/ada.md', 'HEAD'))
      assert.equal((await inspector.file(key, 'characters/ada.md')).markdown, record('Ada'))
      // The native CLI is an optional development prerequisite, not a fake parser.
      const hasNative = await promisify(execFile)('noveltea', ['--version']).then(() => true, () => false)
      if (hasNative) {
        const catalog = await inspector.catalog(key)
        assert.equal(catalog.revision, base)
        assert.deepEqual(catalog.files.map(f => f.path), ['characters/ada.md'])
        assert.equal(catalog.records[0]?.id, 'character.ada')
        assert.equal(catalog.records[0]?.title, 'Ada')
        assert.ok('foundation' in catalog.readiness)
        inspection = { commitSha: base, draftSha: draft, status: 'active', activeUnits: [] } as unknown as ThreadInspection
        const staged = await inspector.catalog(key)
        assert.equal(staged.revision, draft)
        assert.equal(staged.records[0]?.title, 'Staged Ada')
        assert.deepEqual(staged.stagedPaths, ['characters/ada.md'])
      }
    }
  } finally {
    await connection.shared.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('inspector exposes native authored-content and route metrics and related context', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-inspector-metrics-'))
  const connection = await openMigratedDatabase({ backend: 'sqlite', path: ':memory:' })
  try {
    const store = new StudioStore(connection.shared)
    const owner = await store.ensureUser({ id: 'owner', name: 'Owner', email: 'owner@local.invalid', role: 'author' })
    const repo = join(dir, 'repo')
    await mkdir(repo)
    await git(repo, 'init', '-b', 'main')
    await cp(join(homedir(), 'dev/noveltea-skills/skills/nt-catalog/examples/harbor-note'), join(repo, 'story'), { recursive: true })
    await commit(repo, 'Harbor Note')
    const repos = new StoryRepoManager(store, join(dir, 'data'))
    const story = await repos.createStory(owner.id, { title: 'Harbor Note', sourceKind: 'local', repoPath: repo, storySubdir: 'story' })
    const [thread] = await store.listThreads(owner.id, story.id)
    const key = { ownerId: owner.id, threadId: thread!.id }
    const inspector = new StoryInspectorService(repos, async () => null)
    const catalog = await inspector.catalog(key)
    assert.ok(catalog.totalWordCount !== null && catalog.totalWordCount > 0)
    assert.equal(catalog.records.find(r => r.id === 'authored-content.note-text')?.wordCount, catalog.totalWordCount)
    assert.equal(catalog.files.find(f => f.path === 'authored-content/note-text.md')?.wordCount, catalog.totalWordCount)
    assert.ok(catalog.routes.length >= 2)
    assert.ok(catalog.routes.every(r => r.wordCount !== null && r.wordCount > 0))
    const context = await inspector.context(key, 'milestone.note-decided')
    assert.equal(context.success, true)
    assert.ok(context.manifest?.files.some(f => f.id === 'milestone.note-decided'))
    await assert.rejects(inspector.context(key, 'missing.record'), /Story record not found/)
  } finally {
    await connection.shared.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('paginated Git history includes commits predating attachment and rejects foreign revisions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-inspector-history-'))
  const connection = await openMigratedDatabase({ backend: 'sqlite', path: ':memory:' })
  try {
    const store = new StudioStore(connection.shared)
    const owner = await store.ensureUser({ id: 'owner', name: 'Owner', email: 'owner@local.invalid', role: 'author' })
    const repo = join(dir, 'repo')
    await mkdir(join(repo, 'characters'), { recursive: true })
    await git(repo, 'init', '-b', 'main')
    await writeFile(join(repo, 'characters/ada.md'), record('Old Ada'))
    const first = await commit(repo, 'First')
    for (let i = 0; i < 105; i++) await git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@local.invalid', 'commit', '--allow-empty', '-m', 'History ' + i)
    const head = await git(repo, 'rev-parse', 'HEAD')
    const repos = new StoryRepoManager(store, join(dir, 'data'))
    const story = await repos.createStory(owner.id, { title: 'History', sourceKind: 'local', repoPath: repo })
    const [thread] = await store.listThreads(owner.id, story.id)
    const key = { ownerId: owner.id, threadId: thread!.id }
    const inspector = new StoryInspectorService(repos, async () => null)
    const page = await inspector.history(key, head, 0)
    assert.equal(page.commits.length, 100)
    assert.equal(page.commits[0]?.sha, head)
    assert.equal(page.nextOffset, 100)
    const older = await inspector.history(key, head, page.nextOffset!)
    assert.equal(older.commits.length, 6)
    assert.equal(older.commits.at(-1)?.sha, first)
    assert.equal(older.nextOffset, null)
    assert.equal(new Set([...page.commits, ...older.commits].map(c => c.sha)).size, 106)
    assert.match((await inspector.diff(key, first)).files[0]!.patch, /\+title: Old Ada/)
    await assert.rejects(inspector.history({ ...key, ownerId: 'other' }, head, 0))
    await assert.rejects(inspector.history(key, first, 0), /revision changed/)
    await assert.rejects(inspector.history(key, head, -1), /offset/)
  } finally {
    await connection.shared.close()
    await rm(dir, { recursive: true, force: true })
  }
})
