import { test } from 'node:test'
import { piSessionPathSegment } from '@noveltea/engine'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import Database from 'better-sqlite3'
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite'
import { openSchemaConnection } from '../src/db/kysely-connection'
import { migrateDatabase } from '../src/db/migrations'
import type { StudioDb } from '../src/db/studio-db'
import { StudioStore } from '../src/db/studio-store'
import { StoryRepoManager } from '../src/lib/story-repo.server'
import { cutoverIdentity } from '../src/db/migrations/0004_git_connections'
import { createCatalogPlan, manifestDigest } from '../src/db/migrations/catalog-plan'
import { inventoryOwnedStorage } from '../src/db/maintenance/owned-storage'
import { captureSqliteBackup } from '../src/db/maintenance/backup'
import { stageBackedUpSqliteCutover, activateSqliteCutover, restoreSqliteCutover } from '../src/db/maintenance/activate'
import { writeMaintenanceEvidence } from '../src/db/maintenance/evidence'
import { readMaintenanceJournal, readCompleteGeneration } from '../src/db/storage-generation'

const now = '2026-11-30T00:00:00.000Z'
function git(path: string, ...args: string[]) {
  return execFileSync('git', ['-C', path, ...args], { encoding: 'utf8' }).trim()
}
for (const local of [false, true]) for (const interruption of [null, 'SQL_ACTIVE', 'CHECKPOINT_ACTIVE', 'STORAGE_ACTIVE', 'CLI', 'CLI_CRASH'] as const) test('approved SQLite/Git cutover ' + (local ? 'external local ' : 'managed ') + (interruption ? 'restores after ' + interruption : 'stages and activates without releasing'), async () => {
  const root = await mkdtemp(join(tmpdir(), 'studio-stage-'))
  try {
    const data = join(root, 'data'), workspace = join(root, 'workspace')
    const cli = interruption === 'CLI' || interruption === 'CLI_CRASH'
    const gitStage = cli ? join(workspace, '.cutover-fixture') : join(root, 'git-stage'), dataStage = cli ? join(data, 'migrations', 'fixture', 'stage') : join(root, 'data-stage')
    const backup = join(root, 'backup')
    for (const path of [data, workspace, gitStage, dataStage, backup]) await mkdir(path, { mode: 0o700, recursive: true })
    const repo = local ? join(root, 'external') : join(workspace, 'managed', 'owner', 'story', 'repo')
    const worktree = local ? join(data, 'worktrees', 'owner', 'thread') : join(workspace, 'managed', 'owner', 'story', 'worktrees', 'thread')
    await mkdir(repo, { recursive: true })
    await mkdir(join(worktree, '..'), { recursive: true })
    git(repo, 'init', '-b', 'main')
    git(repo, 'config', 'user.name', 'Fixture')
    git(repo, 'config', 'user.email', 'fixture@example.invalid')
    await writeFile(join(repo, 'story.md'), 'original')
    git(repo, 'add', '.'); git(repo, 'commit', '-m', 'original')
    const sha = git(repo, 'rev-parse', 'HEAD')
    git(repo, 'worktree', 'add', '-b', 'studio/thread', worktree)
    await writeFile(join(worktree, 'story.md'), 'private edit')
    const repositoryId = local ? cutoverIdentity(['repository', 'owner', 'local', join(repo, '.git')]) : cutoverIdentity(['repository', 'owner', 'managed', 'story'])
    const final = local ? join(workspace, 'worktrees', 'owner', 'thread') : join(workspace, 'managed', 'owner', repositoryId, 'worktrees', 'thread')
    const connection = openSchemaConnection<any>({ backend: 'sqlite', path: join(data, 'studio.sqlite') })
    let catalog
    try {
      await migrateDatabase(connection.db, '0003_multi_user')
      await connection.db.insertInto('users').values({ id: 'owner', email: 'owner@example.invalid', name: 'Owner', role: 'admin', createdAt: now, updatedAt: now }).execute()
      await connection.db.insertInto('stories').values({ id: 'story', ownerId: 'owner', sourceKind: local ? 'local' : 'managed', title: 'Story', repoPath: repo, storySubdir: '', createdAt: now, updatedAt: now }).execute()
      await connection.db.insertInto('threads').values({ id: 'thread', ownerId: 'owner', storyId: 'story', title: 'Thread', branchName: 'studio/thread', worktreePath: worktree,
        baseSha: sha, defaultMode: 'collaborative', roleOverridesJson: '{}', budgetOverridesJson: '{}', archivedAt: now, createdAt: now, updatedAt: now }).execute()
      catalog = await createCatalogPlan(connection.db, { generationId: 'fixture', observedAt: now, evidence: {
        stories: [{ id: 'story', sourceRepoPath: repo, canonicalRoot: repo, canonicalCommonDir: join(repo, '.git'), storySubdir: '' }],
        threads: [{ id: 'thread', sourceWorktreePath: worktree, worktreePath: final, verifiedTarget: null }], selectedAccounts: [],
      } })
    } finally { await connection.shared.close() }
    const transcriptDir = join(data, 'pi-sessions', ...['owner', 'thread', 'planner-session'].map(piSessionPathSegment))
    const transcript = join(transcriptDir, 'session.jsonl')
    const transcriptBytes = JSON.stringify({ type: 'session', version: 3, id: 'session', cwd: join(transcriptDir, '..') }) + '\n' +
      JSON.stringify({ type: 'custom', id: 'anchor', parentId: null, customType: 'noveltea-planner-boundary', data: 'boundary' }) + '\n'
    await mkdir(transcriptDir, { recursive: true })
    await writeFile(transcript, transcriptBytes)
    const checkpoint = new Database(join(data, 'checkpoints.sqlite'))
    const saver = new SqliteSaver(checkpoint)
    const config = await saver.put({ configurable: { thread_id: JSON.stringify(['owner', 'thread']), checkpoint_ns: '' } },
      { v: 4, id: 'checkpoint', ts: now, channel_values: { storyRoot: worktree, objective: worktree, commitSha: sha, plannerSessionId: 'planner-session', plannerContext: { boundaryId: 'boundary', commitSha: sha, draftSha: null } }, channel_versions: { storyRoot: 1 }, versions_seen: {} },
      { source: 'input', step: 0, parents: {} })
    checkpoint.close()
    const inventory = inventoryOwnedStorage(catalog, { data, workspace, stage: gitStage })
    const manifest = { version: 1, catalog, inventory }
    const manifestPath = join(root, 'manifest.json'), journalPath = cli ? join(data, 'migrations', 'journal.json') : join(root, 'journal.json')
    if (cli) {
      const configPath = join(root, 'config.json'), deployment = join(root, 'deployment.env')
      await writeFile(deployment, 'FIXTURE=1\n', { mode: 0o600 })
      await writeFile(configPath, JSON.stringify({ designRevision: '165291b', generationId: 'fixture', observedAt: now, paths: { data, workspace, gitStage, dataStage, manifestPath, journalPath, backup, configuration: [deployment] }, deployment: { kind: 'local' }, database: { backend: 'sqlite' }, decisions: { selectedAccounts: [], publicationTargets: [] } }), { mode: 0o600 })
      const run = (command: string, ...args: string[]) => execFileSync(process.execPath, ['--import', 'tsx', 'src/db/maintenance/cli.ts', command, configPath, '--offline-confirmed', ...args], { encoding: 'utf8' })
      if (local) {
        await writeMaintenanceEvidence(journalPath, { version: 1, generationId: 'fixture', manifestSha256: null, sourceSchemaHistory: [], sourceSchemaSha256: null,
          schemaVersion: '0005_repository_catalog', planRef: null, planSha256: null, backupRef: null, backupSha256: null, phase: 'QUIESCING', steps: {} }, 0o640)
        await writeFile(join(backup, 'partial-backup'), 'retain me')
        run('prepare', '--retry')
        const { readdir } = await import('node:fs/promises')
        const previous = (await readdir(root)).find(n => n.startsWith('backup.failed-'))
        assert.ok(previous)
        assert.equal(await readFile(join(root, previous, 'partial-backup'), 'utf8'), 'retain me')
      } else run('prepare')
      const prepared = await readMaintenanceJournal(journalPath)
      assert.equal(prepared.phase, 'BACKED_UP')
      assert.throws(() => run('stage', '0'.repeat(64)))
      if (local) {
        await writeFile(join(dataStage, 'studio.sqlite'), 'partial stage')
        run('stage', prepared.manifestSha256!, '--retry')
      } else run('stage', prepared.manifestSha256!)
      if (interruption === 'CLI_CRASH') {
        const preload = join(root, 'crash.mjs')
        await writeFile(preload, "import {subscribe} from 'node:diagnostics_channel';subscribe('noveltea.maintenance.boundary',event=>{if(event===process.env.CERT_FAULT)process.kill(process.pid,'SIGKILL')})")
        const crash = (point: string, command: string, ...args: string[]) => {
          const result = spawnSync(process.execPath, ['--import', 'tsx', '--import', preload,
            'src/db/maintenance/cli.ts', command, configPath, '--offline-confirmed', ...args],
            { env: { ...process.env, CERT_FAULT: point }, encoding: 'utf8' })
          assert.equal(result.signal, 'SIGKILL', result.stderr)
        }
        crash(local ? 'activate:external-link' : 'activate:repository-move', 'activate', prepared.manifestSha256!)
        await assert.rejects(readCompleteGeneration(journalPath), /maintenance/)
        crash('restore:install-entry', 'restore')
        await assert.rejects(readCompleteGeneration(journalPath), /maintenance/)
        run('restore')
        assert.equal((await readMaintenanceJournal(journalPath)).phase, 'RESTORED_LEGACY')
        assert.equal(git(worktree, 'rev-parse', 'HEAD'), sha)
        assert.equal(await readFile(join(worktree, 'story.md'), 'utf8'), 'private edit')
        assert.equal(await readFile(transcript, 'utf8'), transcriptBytes)
        const restored = new SqliteSaver(new Database(join(data, 'checkpoints.sqlite')))
        try { assert.equal((await restored.getTuple(config))?.checkpoint.channel_values.storyRoot, worktree) }
        finally { restored.db.close() }
        return
      }
      run('activate', prepared.manifestSha256!)
      assert.equal(git(final, 'rev-parse', 'HEAD'), sha)
      run('verify', prepared.manifestSha256!)
      assert.ok((await readMaintenanceJournal(journalPath)).steps.VERIFIED)
      await assert.rejects(readCompleteGeneration(journalPath), /maintenance/)
      const changed = join(final, 'story.md')
      await writeFile(changed, 'tampered')
      assert.throws(() => run('verify', prepared.manifestSha256!))
      assert.equal((await readMaintenanceJournal(journalPath)).steps.VERIFIED, undefined)
      await writeFile(changed, 'private edit')
      run('verify', prepared.manifestSha256!)
      run('restore')
      assert.equal((await readMaintenanceJournal(journalPath)).phase, 'RESTORED_LEGACY')
      assert.equal(git(worktree, 'rev-parse', 'HEAD'), sha)
      assert.equal(await readFile(transcript, 'utf8'), transcriptBytes)
      return
    }
    const planSha256 = await writeMaintenanceEvidence(manifestPath, manifest, 0o600)
    await writeMaintenanceEvidence(journalPath, { version: 1, generationId: 'fixture', manifestSha256: manifestDigest(manifest), schemaVersion: '0005_repository_catalog',
      sourceSchemaHistory: catalog.sourceSchemaHistory, sourceSchemaSha256: catalog.sourceSchemaSha256, planRef: 'fixture-plan', planSha256, backupRef: null, backupSha256: null,
      phase: 'QUIESCING', steps: {} }, 0o640)
    const paths = { data, workspace, gitStage, dataStage, manifestPath, journalPath, backup, configuration: [] }
    await captureSqliteBackup(paths)
    const evidence = await stageBackedUpSqliteCutover(paths)
    assert.equal((await readMaintenanceJournal(journalPath)).phase, 'STAGED')
    await assert.rejects(readCompleteGeneration(journalPath), /maintenance/)
    assert.equal(evidence.git.length, local ? 0 : 1)
    assert.equal(evidence.locals.length, local ? 1 : 0)
    assert.equal(existsSync(final), false)
    const staged = local ? join(gitStage, 'local', 'owner', 'thread') : join(gitStage, repositoryId, 'worktrees', 'thread')
    assert.equal(await readFile(join(staged, 'story.md'), 'utf8'), 'private edit')
    if (!local) assert.equal(git(staged, 'rev-parse', 'HEAD'), sha)
    assert.equal(await readFile(join(worktree, 'story.md'), 'utf8'), 'private edit')
    const sourceDb = new Database(join(data, 'studio.sqlite'), { fileMustExist: true })
    const stageDb = new Database(join(dataStage, 'studio.sqlite'), { fileMustExist: true })
    const stageCheckpoints = new SqliteSaver(new Database(join(dataStage, 'checkpoints.sqlite')))
    const oldCheckpoints = new SqliteSaver(new Database(join(data, 'checkpoints.sqlite')))
    try {
      assert.equal((sourceDb.prepare('select worktree_path from threads').get() as { worktree_path: string }).worktree_path, worktree)
      assert.equal((stageDb.prepare('select worktree_path from threads').get() as { worktree_path: string }).worktree_path, final)
      assert.equal((await stageCheckpoints.getTuple(config))?.checkpoint.channel_values.storyRoot, final)
      assert.equal((await stageCheckpoints.getTuple(config))?.checkpoint.channel_values.objective, worktree)
      assert.equal((await oldCheckpoints.getTuple(config))?.checkpoint.channel_values.storyRoot, worktree)
    } finally { sourceDb.close(); stageDb.close(); stageCheckpoints.db.close(); oldCheckpoints.db.close() }
    if (interruption) {
      await assert.rejects(activateSqliteCutover(paths, step => { if (step === interruption) throw new Error('injected activation fault') }), /injected activation fault/)
      assert.equal((await readMaintenanceJournal(journalPath)).phase, 'ACTIVATING')
      await assert.rejects(readCompleteGeneration(journalPath), /maintenance/)
      await restoreSqliteCutover(paths)
      assert.equal((await readMaintenanceJournal(journalPath)).phase, 'RESTORED_LEGACY')
      assert.equal(git(worktree, 'rev-parse', 'HEAD'), sha)
      assert.equal(await readFile(join(worktree, 'story.md'), 'utf8'), 'private edit')
      const restored = new SqliteSaver(new Database(join(data, 'checkpoints.sqlite')))
      try { assert.equal((await restored.getTuple(config))?.checkpoint.channel_values.storyRoot, worktree) }
      finally { restored.db.close() }
    } else {
      await activateSqliteCutover(paths)
      assert.equal((await readMaintenanceJournal(journalPath)).phase, 'ACTIVATING')
      await assert.rejects(readCompleteGeneration(journalPath), /maintenance/)
      assert.equal(existsSync(worktree), false)
      assert.equal(git(final, 'rev-parse', 'HEAD'), sha)
      assert.equal(await readFile(join(final, 'story.md'), 'utf8'), 'private edit')
      assert.equal(git(final, 'rev-parse', '--path-format=absolute', '--git-common-dir'), local ? join(repo, '.git') : join(final, '..', '..', 'repo', '.git'))
      const current = openSchemaConnection<StudioDb>({ backend: 'sqlite', path: join(data, 'studio.sqlite'), fileMustExist: true })
      try {
        const store = new StudioStore(current.shared)
        const manager = new StoryRepoManager(store, data, 'local', undefined, { workspaceDir: workspace })
        const retained = await manager.resolveThread('owner', 'thread')
        assert.equal(retained.story.repositoryId, repositoryId)
        assert.equal(retained.storyRoot, final)
        assert.equal(await readFile(join(retained.storyRoot, 'story.md'), 'utf8'), 'private edit')
      } finally { await current.shared.close() }
      const active = new SqliteSaver(new Database(join(data, 'checkpoints.sqlite')))
      try { assert.equal((await active.getTuple(config))?.checkpoint.channel_values.storyRoot, final) }
      finally { active.db.close() }
    }

    assert.equal(await readFile(transcript, 'utf8'), transcriptBytes)
  } finally { await rm(root, { recursive: true, force: true }) }
})
