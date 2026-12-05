import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, rm, writeFile, symlink, readFile, cp } from 'node:fs/promises'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { openCurrentTestDatabase as openMigratedDatabase } from './current-schema-fixture'
import { addUnboundMilestone, assertNativeChronology, makePrerequisitesOnly } from './chronology-fixture'
import { StudioStore } from '../src/db/studio-store'
import { StoryRepoManager } from '../src/lib/story-repo.server'
import { StoryInspectorService, validateStoryGraphManifest } from '../src/lib/story-inspector.server'
import { StudioClientError } from '../src/lib/session.server'
import type { StoryRecord } from '../src/lib/story-inspector'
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
      await writeFile(join(root, 'characters/ignored.txt'), 'Not Markdown')
      const base = await commit(repo, 'Base')
      const story = await repos.createStory(owner.id, { title: 'Story', sourceKind: 'local', repoPath: repo, storySubdir: subdir })
      const [thread] = await store.listThreads(owner.id, story.id)
      const key = { ownerId: owner.id, threadId: thread!.id }
      const worktree = thread!.worktreePath
      let inspection: ThreadInspection | null = null
      const inspector = new StoryInspectorService(repos, async () => inspection)
      assert.equal((await inspector.file(key, 'characters/ada.md')).markdown, record('Ada'))
      const batch = await inspector.scenes(key, ['characters/ada.md'], base)
      assert.deepEqual(batch, { revision: base, scenes: [{ path: 'characters/ada.md', markdown: record('Ada') }] })
      for (const path of ['characters/secret.md', '../sibling.md', 'characters/ignored.txt', 'characters/./ada.md', '/characters/ada.md']) {
        await assert.rejects(inspector.scenes(key, ['characters/ada.md', path]), { status: 404 })
      }
      await assert.rejects(inspector.scenes(key, Array(10001).fill('characters/ada.md')), { status: 413 })
      await assert.rejects(inspector.scenes(key, Array(2000).fill('a'.repeat(600) + '.md')), { status: 413 })
      await assert.rejects(inspector.scenes({ ...key, ownerId: other.id }, ['characters/ada.md']))
      if (subdir) await assert.rejects(inspector.scenes(key, ['sibling.md']), { status: 404 })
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
      await assert.rejects(inspector.scenes(key, ['characters/ada.md'], draft), { status: 404 })
      inspection = { commitSha: base, draftSha: null, status: 'completed', activeUnits: [],
        checkpoints: [{ checkpointId: 'saved', draftSha: draft, commitSha: base, createdAt: null }] } as unknown as ThreadInspection
      assert.deepEqual(await inspector.checkpoints(key), [{ checkpointId: 'saved', draftSha: draft, commitSha: base, createdAt: null }])
      await assert.rejects(inspector.checkpoints({ ...key, ownerId: other.id }))
      assert.equal((await inspector.diff(key, draft)).base, base)
      assert.equal((await inspector.file(key, 'characters/ada.md', draft)).markdown, record('Staged Ada'))
      assert.equal((await inspector.scenes(key, ['characters/ada.md'], draft)).scenes[0]?.markdown, record('Staged Ada'))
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
    const milestonePath = join(repo, 'story/milestones/note-decided.md')
    const milestone = await readFile(milestonePath, 'utf8')
    await writeFile(milestonePath, milestone.replace(/\r?\n---\r?\n/, '\nduration_minutes:\n  narrative: { min_minutes: 3.5, max_minutes: 5 }\n  exploration: { min_minutes: 0, max_minutes: 3 }\n---\n'))
    await commit(repo, 'Harbor Note')
    const repos = new StoryRepoManager(store, join(dir, 'data'))
    const story = await repos.createStory(owner.id, { title: 'Harbor Note', sourceKind: 'local', repoPath: repo, storySubdir: 'story' })
    const [thread] = await store.listThreads(owner.id, story.id)
    const key = { ownerId: owner.id, threadId: thread!.id }
    const inspector = new StoryInspectorService(repos, async () => null)
    const nativeBinary = (await promisify(execFile)('which', ['noveltea'])).stdout.trim()
    const wrapperDir = join(dir, 'bin')
    const nativeLog = join(dir, 'native-invocations')
    await mkdir(wrapperDir)
    await writeFile(join(wrapperDir, 'noveltea'), '#!/bin/sh\nprintf "%s\\n" "$4" >> "$INSPECTOR_TEST_NATIVE_LOG"\nexec "$INSPECTOR_TEST_NATIVE_BINARY" "$@"\n', { mode: 0o755 })
    const previousPath = process.env.PATH
    process.env.PATH = wrapperDir + ':' + previousPath
    process.env.INSPECTOR_TEST_NATIVE_BINARY = nativeBinary
    process.env.INSPECTOR_TEST_NATIVE_LOG = nativeLog
    const catalog = await inspector.catalog(key).finally(() => {
      if (previousPath === undefined) delete process.env.PATH
      else process.env.PATH = previousPath
      delete process.env.INSPECTOR_TEST_NATIVE_BINARY
      delete process.env.INSPECTOR_TEST_NATIVE_LOG
    })
    assert.deepEqual((await readFile(nativeLog, 'utf8')).trim().split('\n').sort(), ['metrics', 'validate'])
    assert.ok(catalog.totalWordCount !== null && catalog.totalWordCount > 0)
    assert.equal(catalog.records.find(r => r.id === 'authored-content.note-text')?.wordCount, catalog.totalWordCount)
    assert.equal(catalog.files.find(f => f.path === 'authored-content/note-text.md')?.wordCount, catalog.totalWordCount)
    assert.deepEqual(catalog.records.filter(r => r.type === 'event').map(r => [r.id, r.chronologyLayer]), [
      ['event.find-note', 0], ['event.share-note', 1],
    ])
    assert.deepEqual(catalog.records.find(r => r.id === 'milestone.note-decided')?.fulfillment, { any_of: [['event.share-note']] })
    assert.deepEqual(catalog.records.find(r => r.id === 'event.share-note')?.arcs, ['arc.warn-harbor'])
    assert.equal(catalog.records.find(r => r.id === 'event.share-note')?.hasBranchAlternatives, true)
    assert.equal(catalog.records.find(r => r.id === 'event.find-note')?.hasBranchAlternatives, false)
    assert.deepEqual(catalog.records.find(r => r.id === 'authored-content.note-text')?.events, ['event.find-note', 'event.share-note'])
    assert.equal(catalog.records.find(r => r.id === 'authored-content.note-text')?.chronologyLayer, 0)
    assert.ok(catalog.routes.length >= 2)
    assert.ok(catalog.routes.every(r => r.wordCount !== null && r.wordCount > 0))
    for (const route of catalog.routes) assert.deepEqual(route.totalMinutes, { min_minutes: 3.5, max_minutes: 8 })
    for (const route of catalog.routes) {
      assert.deepEqual(route.completedEvents, ['event.find-note', 'event.share-note'])
      assert.equal(route.chosenBranches[0], 'event.find-note#compare/recognize')
      assert.deepEqual(route.milestones.map(m => m.milestoneId), ['milestone.note-decided'])
      assert.deepEqual(route.authoredContentIds, ['authored-content.note-text'])
      assert.equal(route.choiceOutcomes[0]?.title, 'Show the Note?')
      assert.ok(['hide', 'share'].includes(route.choiceOutcomes[0]!.outcome))
    }
    const paths = ['events/share-note.md', 'authored-content/note-text.md', 'events/find-note.md']
    const tracePath = join(dir, 'git-trace.jsonl')
    const previousTrace = process.env.GIT_TRACE2_EVENT
    process.env.GIT_TRACE2_EVENT = tracePath
    const scenes = await inspector.scenes(key, paths, catalog.revision).finally(() => {
      if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT
      else process.env.GIT_TRACE2_EVENT = previousTrace
    })
    const commands = (await readFile(tracePath, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
      .filter(event => event.event === 'start').map(event => event.argv as string[])
    assert.equal(commands.filter(args => args.includes('ls-tree')).length, 1)
    assert.equal(commands.filter(args => args.includes('cat-file')).length, 1)
    assert.ok(commands.some(args => args.includes('cat-file') && args.includes('--batch')))
    assert.equal(scenes.revision, catalog.revision)
    assert.deepEqual(scenes.scenes.map(s => s.path), paths)
    for (const scene of scenes.scenes) assert.equal(scene.markdown, await readFile(join(repo, 'story', scene.path), 'utf8'))
    const context = await inspector.context(key, 'milestone.note-decided')
    assert.equal(context.success, true)
    assert.ok(context.manifest?.files.some(f => f.id === 'milestone.note-decided'))
    await assert.rejects(inspector.context(key, 'missing.record'), /Story record not found/)
    const worktree = join(thread!.worktreePath, 'story')
    await makePrerequisitesOnly(worktree)
    const prerequisitesRevision = await commit(thread!.worktreePath, 'Prerequisites-only chronology')
    assertNativeChronology(await inspector.catalog(key, prerequisitesRevision))
    await addUnboundMilestone(worktree)
    const partialRevision = await commit(thread!.worktreePath, 'Partial milestone')
    assertNativeChronology(await inspector.catalog(key, partialRevision), true)

    await writeFile(join(worktree, 'authored-content/large.md'), 'x'.repeat(512 * 1024 + 1))
    await writeFile(join(worktree, 'authored-content/limit.md'), 'é'.repeat(256 * 1024))
    const largeRevision = await commit(thread!.worktreePath, 'Scene limits')
    await assert.rejects(inspector.scenes(key, ['authored-content/large.md'], largeRevision), { status: 413 })
    await assert.rejects(inspector.scenes(key, Array(65).fill('authored-content/limit.md'), largeRevision), { status: 413 })
    assert.equal((await inspector.scenes(key, ['authored-content/limit.md'], largeRevision)).scenes[0]?.markdown.length, 256 * 1024)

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

test('validateStoryGraphManifest enforces protocol, bounds, canonical records, deduplication, and 404/409/413 statuses', () => {
  const revision = 'a'.repeat(40)
  const contractRevision = 'contract-rev-1'
  const records: StoryRecord[] = [
    { id: 'milestone.a', type: 'milestone', title: 'A', status: 'draft', path: 'milestones/a.md' },
    { id: 'event.b', type: 'event', title: 'B', status: 'draft', path: 'events/b.md' },
    { id: 'character.c', type: 'character', title: 'C', status: 'draft', path: 'characters/c.md' },
    { id: 'fact.unadmitted', type: 'fact', title: 'Unadmitted', status: 'draft', path: 'facts/unadmitted.md' },
  ]
  const catalog = { contractRevision, records }
  const validEnvelope = (overrides: Record<string, unknown> = {}) => ({
    protocolVersion: 1,
    success: true,
    exitCode: 0,
    diagnostics: [],
    manifest: {
      contractRevision,
      scope: 'related',
      bounded: { truncated: false, maxFiles: 128 },
      unresolved: [],
      files: [
        {
          id: 'milestone.a',
          path: 'milestones/a.md',
          inclusions: [
            { code: 'requested-id', sourceId: 'milestone.a', targetId: 'milestone.a' },
            { code: 'milestone-realization', sourceId: 'milestone.a', targetId: 'event.b' },
          ],
        },
        {
          id: 'event.b',
          path: 'events/b.md',
          inclusions: [
            { code: 'milestone-realization', sourceId: 'milestone.a', targetId: 'event.b' },
            { code: 'declared-prerequisite', sourceId: 'event.b', targetId: 'milestone.a' },
            { code: 'event-state-reference', sourceId: 'event.b', targetId: 'character.c' },
            { code: 'event-state-reference', sourceId: 'event.b', targetId: 'fact.unadmitted' },
          ],
        },
        {
          id: 'character.c',
          path: 'characters/c.md',
          inclusions: [
            { code: 'event-state-reference', sourceId: 'event.b', targetId: 'character.c' },
          ],
        },
      ],
      ...overrides,
    },
  })

  const graph = validateStoryGraphManifest(validEnvelope(), catalog, 'milestone.a', 'related', revision)
  assert.equal(graph.revision, revision)
  assert.equal(graph.selectedId, 'milestone.a')
  assert.equal(graph.scope, 'related')
  assert.equal(graph.maxFiles, 128)
  assert.deepEqual(graph.records.map(r => r.id), ['milestone.a', 'event.b', 'character.c'])
  // Self-provenance dropped, unadmitted endpoint dropped, duplicates collapsed, opposite direction preserved.
  assert.deepEqual(graph.edges, [
    { source: 'milestone.a', target: 'event.b', code: 'milestone-realization' },
    { source: 'event.b', target: 'milestone.a', code: 'declared-prerequisite' },
    { source: 'event.b', target: 'character.c', code: 'event-state-reference' },
  ])

  // In-progress draft Stories with validation diagnostics (success: false, exitCode: 1) still yield valid graphs when manifest is valid
  const draftGraph = validateStoryGraphManifest(
    { ...validEnvelope(), success: false, exitCode: 1, diagnostics: [{ code: 'creative-direction-count', message: 'Missing Creative Direction' }] },
    catalog, 'milestone.a', 'related', revision, 1,
  )
  assert.deepEqual(draftGraph.edges, graph.edges)

  const expectStatus = (status: number, fn: () => unknown) => {
    assert.throws(fn, error => error instanceof StudioClientError && error.status === status)
  }
  // 404 unknown selectedId
  expectStatus(404, () => validateStoryGraphManifest(validEnvelope(), catalog, 'missing.id', 'related', revision))
  // 409 malformed envelopes (bad protocol, inconsistent success/exitCode, fatal exitCode 2, mismatched exitCode, bad diagnostics)
  expectStatus(409, () => validateStoryGraphManifest(null, catalog, 'milestone.a', 'related', revision))
  expectStatus(409, () => validateStoryGraphManifest({ ...validEnvelope(), protocolVersion: 2 }, catalog, 'milestone.a', 'related', revision))
  expectStatus(409, () => validateStoryGraphManifest({ ...validEnvelope(), success: false, exitCode: 0 }, catalog, 'milestone.a', 'related', revision))
  expectStatus(409, () => validateStoryGraphManifest({ ...validEnvelope(), success: true, exitCode: 1 }, catalog, 'milestone.a', 'related', revision))
  expectStatus(409, () => validateStoryGraphManifest({ ...validEnvelope(), success: false, exitCode: 2 }, catalog, 'milestone.a', 'related', revision))
  expectStatus(409, () => validateStoryGraphManifest(validEnvelope(), catalog, 'milestone.a', 'related', revision, 1))
  expectStatus(409, () => validateStoryGraphManifest({ ...validEnvelope(), diagnostics: 'bad' }, catalog, 'milestone.a', 'related', revision))
  // 409 wrong contractRevision & scope mismatch
  expectStatus(409, () => validateStoryGraphManifest(validEnvelope({ contractRevision: 'wrong' }), catalog, 'milestone.a', 'related', revision))
  expectStatus(409, () => validateStoryGraphManifest(validEnvelope({ scope: 'focused' }), catalog, 'milestone.a', 'related', revision))
  // 409 truncated manifests
  expectStatus(409, () => validateStoryGraphManifest(validEnvelope({ bounded: { truncated: true, maxFiles: 128 } }), catalog, 'milestone.a', 'related', revision))
  expectStatus(409, () => validateStoryGraphManifest(validEnvelope({ scope: 'focused', bounded: { truncated: true, maxFiles: 128 } }), catalog, 'milestone.a', 'focused', revision))
  // 409 bounds: maxFiles > 128, files.length > 128, inclusions.length > 256
  expectStatus(409, () => validateStoryGraphManifest(validEnvelope({ bounded: { truncated: false, maxFiles: 129 } }), catalog, 'milestone.a', 'related', revision))
  expectStatus(409, () => validateStoryGraphManifest(validEnvelope({
    files: [{ id: 'milestone.a', path: 'milestones/a.md', inclusions: Array.from({ length: 257 }, (_, i) => ({ code: 'c' + i, sourceId: 'milestone.a', targetId: 'event.b' })) }],
  }), catalog, 'milestone.a', 'related', revision))
  // 409 omitted focus
  expectStatus(409, () => validateStoryGraphManifest(validEnvelope({
    files: [{ id: 'event.b', path: 'events/b.md', inclusions: [] }],
  }), catalog, 'milestone.a', 'related', revision))
  // 409 non-canonical record / mismatched path / duplicate record
  expectStatus(409, () => validateStoryGraphManifest(validEnvelope({
    files: [
      { id: 'milestone.a', path: 'milestones/a.md', inclusions: [] },
      { id: 'event.ghost', path: 'events/ghost.md', inclusions: [] },
    ],
  }), catalog, 'milestone.a', 'related', revision))
  expectStatus(409, () => validateStoryGraphManifest(validEnvelope({
    files: [
      { id: 'milestone.a', path: 'milestones/wrong.md', inclusions: [] },
    ],
  }), catalog, 'milestone.a', 'related', revision))
  expectStatus(409, () => validateStoryGraphManifest(validEnvelope({
    files: [
      { id: 'milestone.a', path: 'milestones/a.md', inclusions: [] },
      { id: 'milestone.a', path: 'milestones/a.md', inclusions: [] },
    ],
  }), catalog, 'milestone.a', 'related', revision))
  // 413 > 2048 deduplicated admitted edges across valid <= 128 files & <= 256 inclusions/file
  const manyRecords: StoryRecord[] = Array.from({ length: 16 }, (_, i) => ({
    id: `event.n${i}`, type: 'event', title: `N${i}`, status: 'draft', path: `events/n${i}.md`,
  }))
  const manyFiles = manyRecords.map((rec, i) => ({
    id: rec.id,
    path: rec.path,
    inclusions: Array.from({ length: 130 }, (_, j) => ({
      code: `link-${j}`,
      sourceId: rec.id,
      targetId: manyRecords[(i + 1) % manyRecords.length]!.id,
    })),
  }))
  expectStatus(413, () => validateStoryGraphManifest({
    protocolVersion: 1, success: true, exitCode: 0, diagnostics: [],
    manifest: { contractRevision, scope: 'related', bounded: { truncated: false, maxFiles: 128 }, unresolved: [], files: manyFiles },
  }, { contractRevision, records: manyRecords }, 'event.n0', 'related', revision))
})

test('StoryInspectorService.graph returns distinct focused vs related neighborhoods, binds historical revisions, deduplicates in-flight calls, and enforces owner isolation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-inspector-graph-'))
  const connection = await openMigratedDatabase({ backend: 'sqlite', path: ':memory:' })
  try {
    const store = new StudioStore(connection.shared)
    const owner = await store.ensureUser({ id: 'owner', name: 'Owner', email: 'owner@local.invalid', role: 'author' })
    const other = await store.ensureUser({ id: 'other', name: 'Other', email: 'other@local.invalid', role: 'author' })
    const repo = join(dir, 'repo')
    await mkdir(repo)
    await git(repo, 'init', '-b', 'main')
    await cp(join(homedir(), 'dev/noveltea-skills/skills/nt-catalog/examples/harbor-note'), join(repo, 'story'), { recursive: true })
    const base = await commit(repo, 'Harbor Note Base')
    const repos = new StoryRepoManager(store, join(dir, 'data'))
    const story = await repos.createStory(owner.id, { title: 'Harbor Note', sourceKind: 'local', repoPath: repo, storySubdir: 'story' })
    const [thread] = await store.listThreads(owner.id, story.id)
    const key = { ownerId: owner.id, threadId: thread!.id }
    const worktree = thread!.worktreePath
    // Create a second commit in the Thread worktree changing Ada's title
    const adaPath = join(worktree, 'story/characters/ada.md')
    const adaBefore = await readFile(adaPath, 'utf8')
    await writeFile(adaPath, adaBefore.replace('title: Ada', 'title: Captain Ada'))
    const head = await commit(worktree, 'Rename Ada')

    const inspector = new StoryInspectorService(repos, async () => null)
    const focused = await inspector.graph(key, { id: 'milestone.note-decided', scope: 'focused' })
    const related = await inspector.graph(key, { id: 'milestone.note-decided', scope: 'related' })
    assert.equal(focused.revision, head)
    assert.equal(focused.scope, 'focused')
    assert.equal(focused.selectedId, 'milestone.note-decided')
    assert.equal(related.revision, head)
    assert.equal(related.scope, 'related')
    assert.ok(related.records.length > focused.records.length)
    assert.ok(related.edges.length > focused.edges.length)
    assert.ok(focused.edges.every(e => e.source !== e.target))
    assert.equal(related.records.find(r => r.id === 'character.ada')?.title, 'Captain Ada')

    // Historical revision binding reads exact historical commit
    const historical = await inspector.graph(key, { id: 'milestone.note-decided', scope: 'related', revision: base })
    assert.equal(historical.revision, base)
    const historicalCatalog = await inspector.catalog(key, base)
    assert.equal(historicalCatalog.revision, base)
    assert.equal(historicalCatalog.records.find(r => r.id === 'character.ada')?.title, 'Ada')
    assert.equal(historical.records.find(r => r.id === 'character.ada')?.title, 'Ada')

    // In-flight deduplication and revision-keyed caching return equal results
    const [a, b] = await Promise.all([
      inspector.graph(key, { id: 'event.share-note', scope: 'focused' }),
      inspector.graph(key, { id: 'event.share-note', scope: 'focused' }),
    ])
    assert.deepEqual(a, b)

    // Pre-aborted signal rejects promptly
    const abort = new AbortController()
    abort.abort()
    await assert.rejects(inspector.graph(key, { id: 'arc.warn-harbor', scope: 'focused' }, abort.signal), { name: 'AbortError' })

    // Hold the native read at its existing private seam until both callers have
    // joined the same entry, then abort just one. The actual surviving read is native.
    const read = inspector['readGraph'].bind(inspector)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let reads = 0
    inspector['readGraph'] = async (...args) => {
      reads++
      await gate
      return read(...args)
    }
    const firstAbort = new AbortController()
    const otherAbort = new AbortController()
    const input = { id: 'arc.warn-harbor', scope: 'related' as const }
    const first = inspector.graph(key, input, firstAbort.signal)
    const second = inspector.graph(key, input, otherAbort.signal)
    const rejected = assert.rejects(first, { name: 'AbortError' })
    try {
      const cacheKey = JSON.stringify([key.ownerId, key.threadId, head, input.id, input.scope])
      for (let i = 0; i < 200 && inspector['graphs'].get(cacheKey)?.waiters !== 2; i++)
        await new Promise(resolve => setTimeout(resolve, 10))
      const entry = inspector['graphs'].get(cacheKey)!
      assert.equal(entry.waiters, 2)
      assert.equal(reads, 1)
      firstAbort.abort()
      await rejected
      assert.equal(entry.waiters, 1)
      assert.equal(entry.controller.signal.aborted, false)
      release()
      const surviving = await second
      assert.equal(surviving.selectedId, input.id)
      assert.equal(entry.waiters, 0)
      assert.deepEqual(await inspector.graph(key, input), surviving)
      assert.equal(reads, 1)
    } finally { release(); inspector['readGraph'] = read }

    // 404 unknown record, 404 unknown revision, owner isolation
    await assert.rejects(inspector.graph(key, { id: 'missing.record', scope: 'focused' }), error => error instanceof StudioClientError && error.status === 404)
    await assert.rejects(inspector.graph(key, { id: 'milestone.note-decided', scope: 'focused', revision: 'f'.repeat(40) }), error => error instanceof StudioClientError && error.status === 404)
    await assert.rejects(inspector.graph({ ...key, ownerId: other.id }, { id: 'milestone.note-decided', scope: 'focused' }))
  } finally {
    await connection.shared.close()
    await rm(dir, { recursive: true, force: true })
  }
})
