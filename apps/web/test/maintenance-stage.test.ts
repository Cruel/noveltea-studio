import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import Database from 'better-sqlite3'
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite'
import { openSchemaConnection } from '../src/db/kysely-connection'
import { migrateDatabase } from '../src/db/migrations'
import { cutoverIdentity } from '../src/db/migrations/0004_git_connections'
import { createCatalogPlan, manifestDigest } from '../src/db/migrations/catalog-plan'
import { inventoryOwnedStorage } from '../src/db/maintenance/owned-storage'
import { stageApprovedSqliteCutover } from '../src/db/maintenance/stage'
import { writeMaintenanceEvidence } from '../src/db/maintenance/evidence'
import { readMaintenanceJournal, readCompleteGeneration } from '../src/db/storage-generation'

const now = '2026-11-30T00:00:00.000Z'
function git(path: string, ...args: string[]) {
  return execFileSync('git', ['-C', path, ...args], { encoding: 'utf8' }).trim()
}
test('approved owned storage and real SQLite SQL/checkpoint migration stage together without source mutation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'studio-stage-'))
  try {
    const data = join(root, 'data'), workspace = join(root, 'workspace')
    const gitStage = join(root, 'git-stage'), dataStage = join(root, 'data-stage')
    for (const path of [data, workspace, gitStage, dataStage]) await mkdir(path, { mode: 0o700 })
    const repo = join(workspace, 'managed', 'owner', 'story', 'repo')
    const worktree = join(workspace, 'managed', 'owner', 'story', 'worktrees', 'thread')
    await mkdir(repo, { recursive: true })
    await mkdir(join(repo, '..', 'worktrees'))
    git(repo, 'init', '-b', 'main')
    git(repo, 'config', 'user.name', 'Fixture')
    git(repo, 'config', 'user.email', 'fixture@example.invalid')
    await writeFile(join(repo, 'story.md'), 'original')
    git(repo, 'add', '.'); git(repo, 'commit', '-m', 'original')
    const sha = git(repo, 'rev-parse', 'HEAD')
    git(repo, 'worktree', 'add', '-b', 'studio/thread', worktree)
    await writeFile(join(worktree, 'story.md'), 'private edit')
    const repositoryId = cutoverIdentity(['repository', 'owner', 'managed', 'story'])
    const final = join(workspace, 'managed', 'owner', repositoryId, 'worktrees', 'thread')
    const connection = openSchemaConnection<any>({ backend: 'sqlite', path: join(data, 'studio.sqlite') })
    let catalog
    try {
      await migrateDatabase(connection.db, '0003_multi_user')
      await connection.db.insertInto('users').values({ id: 'owner', email: 'owner@example.invalid', name: 'Owner', role: 'admin', createdAt: now, updatedAt: now }).execute()
      await connection.db.insertInto('stories').values({ id: 'story', ownerId: 'owner', sourceKind: 'managed', title: 'Story', repoPath: repo, storySubdir: '', createdAt: now, updatedAt: now }).execute()
      await connection.db.insertInto('threads').values({ id: 'thread', ownerId: 'owner', storyId: 'story', title: 'Thread', branchName: 'studio/thread', worktreePath: worktree,
        baseSha: sha, defaultMode: 'collaborative', roleOverridesJson: '{}', budgetOverridesJson: '{}', archivedAt: now, createdAt: now, updatedAt: now }).execute()
      catalog = await createCatalogPlan(connection.db, { generationId: 'fixture', observedAt: now, evidence: {
        stories: [{ id: 'story', sourceRepoPath: repo, canonicalRoot: repo, canonicalCommonDir: join(repo, '.git'), storySubdir: '' }],
        threads: [{ id: 'thread', sourceWorktreePath: worktree, worktreePath: final, verifiedTarget: null }], selectedAccounts: [],
      } })
    } finally { await connection.shared.close() }
    const checkpoint = new Database(join(data, 'checkpoints.sqlite'))
    const saver = new SqliteSaver(checkpoint)
    const config = await saver.put({ configurable: { thread_id: JSON.stringify(['owner', 'thread']), checkpoint_ns: '' } },
      { v: 4, id: 'checkpoint', ts: now, channel_values: { storyRoot: worktree, objective: worktree }, channel_versions: { storyRoot: 1 }, versions_seen: {} },
      { source: 'input', step: 0, parents: {} })
    checkpoint.close()
    const inventory = inventoryOwnedStorage(catalog, { data, workspace, stage: gitStage })
    const manifest = { version: 1, catalog, inventory }
    const manifestPath = join(root, 'manifest.json'), journalPath = join(root, 'journal.json')
    const planSha256 = await writeMaintenanceEvidence(manifestPath, manifest, 0o600)
    await writeMaintenanceEvidence(journalPath, { version: 1, generationId: 'fixture', manifestSha256: manifestDigest(manifest), schemaVersion: '0005_repository_catalog',
      sourceSchemaHistory: catalog.sourceSchemaHistory, sourceSchemaSha256: catalog.sourceSchemaSha256, planRef: 'fixture-plan', planSha256, backupRef: 'fixture-backup', backupSha256: 'c'.repeat(64),
      phase: 'BACKED_UP', steps: {} }, 0o640)
    const evidence = await stageApprovedSqliteCutover({ data, workspace, gitStage, dataStage, manifestPath, journalPath })
    assert.equal((await readMaintenanceJournal(journalPath)).phase, 'STAGED')
    await assert.rejects(readCompleteGeneration(journalPath), /maintenance/)
    assert.equal(evidence.git.length, 1)
    assert.equal(existsSync(final), false)
    const staged = join(gitStage, repositoryId, 'worktrees', 'thread')
    assert.equal(await readFile(join(staged, 'story.md'), 'utf8'), 'private edit')
    assert.equal(git(staged, 'rev-parse', 'HEAD'), sha)
    assert.equal(await readFile(join(worktree, 'story.md'), 'utf8'), 'private edit')
    const sourceDb = new Database(join(data, 'studio.sqlite'), { readonly: true })
    const stageDb = new Database(join(dataStage, 'studio.sqlite'), { readonly: true })
    const stageCheckpoints = new SqliteSaver(new Database(join(dataStage, 'checkpoints.sqlite')))
    const oldCheckpoints = new SqliteSaver(new Database(join(data, 'checkpoints.sqlite')))
    try {
      assert.equal((sourceDb.prepare('select worktree_path from threads').get() as { worktree_path: string }).worktree_path, worktree)
      assert.equal((stageDb.prepare('select worktree_path from threads').get() as { worktree_path: string }).worktree_path, final)
      assert.equal((await stageCheckpoints.getTuple(config))?.checkpoint.channel_values.storyRoot, final)
      assert.equal((await stageCheckpoints.getTuple(config))?.checkpoint.channel_values.objective, worktree)
      assert.equal((await oldCheckpoints.getTuple(config))?.checkpoint.channel_values.storyRoot, worktree)
    } finally { sourceDb.close(); stageDb.close(); stageCheckpoints.db.close(); oldCheckpoints.db.close() }
  } finally { await rm(root, { recursive: true, force: true }) }
})
