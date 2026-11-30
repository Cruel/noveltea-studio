import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { mkdir, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { Pool } from 'pg'
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres'
import { withDisposableState } from './migration-certification/disposable-state'
import { openSchemaConnection } from '../src/db/kysely-connection'
import { migrateDatabase } from '../src/db/migrations'
import { cutoverIdentity } from '../src/db/migrations/0004_git_connections'
import { createCatalogPlan, manifestDigest } from '../src/db/migrations/catalog-plan'
import { inventoryOwnedStorage } from '../src/db/maintenance/owned-storage'
import { capturePostgresBackup, stagePostgresCutover, activatePostgresCutover, restorePostgresCutover } from '../src/db/maintenance/postgres'
import { allowConnections, assertNoSessions, sourceDatabase, ident } from '../src/db/maintenance/postgres-snapshot'
import { verifyOfflineIntegrity } from '../src/db/maintenance/verify'
import { writeMaintenanceEvidence } from '../src/db/maintenance/evidence'
import { readMaintenanceJournal, readCompleteGeneration } from '../src/db/storage-generation'

const url = process.env.NT_TEST_PG_URL
const now = '2026-11-30T00:00:00.000Z'
const git = (path: string, ...args: string[]) => execFileSync('git', ['-C', path, ...args], { encoding: 'utf8' }).trim()
for (const fault of [null, 'SQL_ACTIVE', 'CHECKPOINT_ACTIVE', 'STORAGE_ACTIVE'] as const) test(
  'real PostgreSQL coordinated cutover ' + (fault ? 'restores after ' + fault : 'activates without release'), { skip: !url },
  () => withDisposableState('postgres', url, async state => {
    if (state.options.backend !== 'postgres' || !state.options.connection.connectionString || !url) throw new Error('wrong backend')
    const generationId = randomUUID()
    const options = { sourceUrl: state.options.connection.connectionString, adminUrl: url, storagePath: state.root }
    const admin = new Pool({ connectionString: url })
    const prefix = 'studio_m4_' + createHash('sha256').update(generationId).digest('hex').slice(0, 12) + '_'
    const database = sourceDatabase(options)
    const paths = { data: state.data, workspace: state.git, dataStage: join(state.root, 'data-stage'), gitStage: join(state.root, 'git-stage'),
      backup: join(state.root, 'backup'), manifestPath: join(state.root, 'manifest.json'), journalPath: join(state.root, 'journal.json'), configuration: [] }
    try {
      for (const path of [paths.dataStage, paths.gitStage, paths.backup]) await mkdir(path, { mode: 0o700 })
      const repo = join(state.git, 'managed', 'owner', 'story', 'repo')
      const worktree = join(state.git, 'managed', 'owner', 'story', 'worktrees', 'thread')
      const repositoryId = cutoverIdentity(['repository', 'owner', 'managed', 'story'])
      const final = join(state.git, 'managed', 'owner', repositoryId, 'worktrees', 'thread')
      await mkdir(repo, { recursive: true }); await mkdir(join(worktree, '..'))
      git(repo, 'init', '-b', 'main'); git(repo, 'config', 'user.name', 'Fixture'); git(repo, 'config', 'user.email', 'fixture@example.invalid')
      await writeFile(join(repo, 'story.md'), 'original'); git(repo, 'add', '.'); git(repo, 'commit', '-m', 'original')
      const sha = git(repo, 'rev-parse', 'HEAD')
      git(repo, 'worktree', 'add', '-b', 'studio/thread', worktree)
      await writeFile(join(worktree, 'story.md'), 'private')
      const db = openSchemaConnection<any>(state.options)
      let catalog
      try {
        await migrateDatabase(db.db, '0003_multi_user')
        await db.db.insertInto('users').values({ id: 'owner', email: 'owner@example.invalid', name: 'Owner', role: 'admin', createdAt: now, updatedAt: now }).execute()
        await db.db.insertInto('stories').values({ id: 'story', ownerId: 'owner', sourceKind: 'managed', title: 'Story', repoPath: repo, storySubdir: '', createdAt: now, updatedAt: now }).execute()
        await db.db.insertInto('threads').values({ id: 'thread', ownerId: 'owner', storyId: 'story', title: 'Thread', branchName: 'studio/thread', worktreePath: worktree,
          baseSha: sha, defaultMode: 'collaborative', roleOverridesJson: '{}', budgetOverridesJson: '{}', archivedAt: now, createdAt: now, updatedAt: now }).execute()
        catalog = await createCatalogPlan(db.db, { generationId, observedAt: now, evidence: {
          stories: [{ id: 'story', sourceRepoPath: repo, canonicalRoot: repo, canonicalCommonDir: join(repo, '.git'), storySubdir: '' }],
          threads: [{ id: 'thread', sourceWorktreePath: worktree, worktreePath: final, verifiedTarget: null }], selectedAccounts: [],
        } })
      } finally { await db.shared.close() }
      const source = new Pool(state.options.connection)
      const saver = new PostgresSaver(source, undefined, { schema: 'studio_checkpoints' })
      let config
      try {
        await saver.setup()
        const checkpoint = { v: 4, id: 'checkpoint', ts: now, channel_values: { storyRoot: worktree, objective: worktree }, channel_versions: { storyRoot: 1, objective: 1 }, versions_seen: {} }
        config = await saver.put({ configurable: { thread_id: JSON.stringify(['owner', 'thread']), checkpoint_ns: '' } }, checkpoint, { source: 'input', step: 0, parents: {} }, checkpoint.channel_versions)
      } finally { await source.end() }
      if (!fault) {
        const connected = new Pool(state.options.connection)
        try {
          await connected.query('select 1')
          await assert.rejects(assertNoSessions(admin, database), /still has connected sessions/)
        } finally { await connected.end() }
      }
      await admin.query('alter database ' + ident(database) + ' set statement_timeout to 30000')
      const inventory = inventoryOwnedStorage(catalog, { data: paths.data, workspace: paths.workspace, stage: paths.gitStage })
      const manifest = { version: 1, catalog, inventory }
      const planSha256 = await writeMaintenanceEvidence(paths.manifestPath, manifest, 0o600)
      await writeMaintenanceEvidence(paths.journalPath, { version: 1, generationId, manifestSha256: manifestDigest(manifest), schemaVersion: '0005_repository_catalog',
        sourceSchemaHistory: catalog.sourceSchemaHistory, sourceSchemaSha256: catalog.sourceSchemaSha256, planRef: 'fixture-plan', planSha256, backupRef: null, backupSha256: null,
        phase: 'QUIESCING', steps: {} }, 0o640)
      await capturePostgresBackup(paths, options)
      const staged = await stagePostgresCutover(paths, options)
      assert.equal(staged.git.length, 1)
      assert.equal((await readMaintenanceJournal(paths.journalPath)).phase, 'STAGED')
      if (fault) {
        await assert.rejects(activatePostgresCutover(paths, options, step => { if (step === fault) throw new Error('injected activation fault') }), /injected activation fault/)
        await restorePostgresCutover(paths, options)
        assert.equal((await readMaintenanceJournal(paths.journalPath)).phase, 'RESTORED_LEGACY')
        assert.equal(git(worktree, 'rev-parse', 'HEAD'), sha)
        assert.equal(await readFile(join(worktree, 'story.md'), 'utf8'), 'private')
      } else {
        await activatePostgresCutover(paths, options)
        assert.equal((await readMaintenanceJournal(paths.journalPath)).phase, 'ACTIVATING')
        assert.equal(git(final, 'rev-parse', 'HEAD'), sha)
        assert.equal(await readFile(join(final, 'story.md'), 'utf8'), 'private')
        await verifyOfflineIntegrity(paths, options)
        assert.ok((await readMaintenanceJournal(paths.journalPath)).steps.VERIFIED)
        await allowConnections(admin, database, true)
        const corrupt = new Pool(state.options.connection)
        try { await corrupt.query("update users set name='corrupt fixture' where id='owner'") }
        finally { await corrupt.end(); await allowConnections(admin, database, false) }
        await assert.rejects(verifyOfflineIntegrity(paths, options), /preserved rows differ/)
        assert.equal((await readMaintenanceJournal(paths.journalPath)).steps.VERIFIED, undefined)
        await allowConnections(admin, database, true)
        const repair = new Pool(state.options.connection)
        try { await repair.query("update users set name='Owner' where id='owner'") }
        finally { await repair.end(); await allowConnections(admin, database, false) }
        await verifyOfflineIntegrity(paths, options)
        assert.ok((await readMaintenanceJournal(paths.journalPath)).steps.VERIFIED)
      }
      await assert.rejects(readCompleteGeneration(paths.journalPath), /maintenance/)
      assert.equal((await admin.query('select datallowconn from pg_database where datname=$1', [database])).rows[0]?.datallowconn, false)
      await allowConnections(admin, database, true)
      const restored = new Pool(state.options.connection)
      try {
        const active = new PostgresSaver(restored, undefined, { schema: 'studio_checkpoints' })
        const tuple = await active.getTuple(config)
        assert.equal(tuple?.checkpoint.channel_values.storyRoot, fault ? worktree : final)
        assert.equal(tuple?.checkpoint.channel_values.objective, worktree)
      } finally { await restored.end() }
    } finally {
      // Only generated disposable fixture databases may be deleted.
      const names = (await admin.query<{ datname: string }>('select datname from pg_database where left(datname,$1)=$2', [prefix.length, prefix])).rows
      for (const { datname } of names) await admin.query('drop database ' + ident(datname))
      await admin.end()
    }
  }))
