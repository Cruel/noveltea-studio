import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'kysely'
import { Migrator } from 'kysely/migration'
import { migrations } from '../src/db/migrations/registry'
import { gitConnectionsMigration } from '../src/db/migrations/0004_git_connections'
import { openSchemaConnection, type DatabaseOptions } from '../src/db/kysely-connection'
import { migrateDatabase } from '../src/db/migrations'
import { schemaManifestFor } from './migration-certification/manifest'
import { migrateCutoverDatabase, assertAppGeneration, openCutoverSchemaForVerification } from '../src/db/migrations/cutover'
import { withDisposablePostgres } from '../src/db/disposable-postgres'
import { createCatalogPlan, manifestDigest } from '../src/db/migrations/catalog-plan'

const now = '2026-11-30T00:00:00.000Z'
async function upgrade(options: DatabaseOptions) {
  const { db, shared } = openSchemaConnection<any>(options)
  try {
    await migrateDatabase(db, '0003_multi_user')
    await db.insertInto('users').values({ id: 'owner', email: 'owner@example.invalid', name: 'Owner',
      role: 'admin', createdAt: now, updatedAt: now }).execute()
    await db.insertInto('accounts').values({ id: 'login', userId: 'owner', providerId: 'github',
      accountId: '42', accessToken: 'opaque', createdAt: now, updatedAt: now }).execute()
    const story = { ownerId: 'owner', title: 'Story', sourceKind: 'github', remoteRepoId: '100',
      remoteFullName: 'x/y', defaultBranch: 'main', createdAt: now, updatedAt: now }
    await db.insertInto('stories').values([
      { ...story, id: 's1', repoPath: '/old/s1', storySubdir: 'first' },
      { ...story, id: 's2', repoPath: '/old/s2', storySubdir: 'second' },
    ]).execute()
    const thread = { id: 't1', storyId: 's1', ownerId: 'owner', title: 'Thread', branchName: 'studio/t1',
      worktreePath: '/old/t1', defaultMode: 'collaborative', roleOverridesJson: '{}', budgetOverridesJson: '{}',
      createdAt: now, updatedAt: now, archivedAt: now, baseSha: 'a'.repeat(40) }
    await db.insertInto('threads').values(thread).execute()
    await db.insertInto('threadMessages').values({ id: 'm1', threadId: 't1', ownerId: 'owner',
      kind: 'author_prompt', body: '/old/t1 is authored text', createdAt: now }).execute()
    await db.insertInto('threadSteering').values({ id: 'st1', threadId: 't1', ownerId: 'owner',
      message: 'keep', status: 'pending', createdAt: now }).execute()
    await db.insertInto('publications').values({ id: 'p1', ownerId: 'owner', threadId: 't1', provider: 'github',
      remoteBranch: 'studio/t1', targetBranch: 'release', headSha: 'b'.repeat(40), phase: 'linked',
      number: 7, url: 'https://github.com/x/y/pull/7', createdAt: now, updatedAt: now }).execute()
    await db.insertInto('ownerSettings').values({ ownerId: 'owner', roleProfilesJson: '{"saved":true}', defaultBudgetJson: '{}', updatedAt: now }).execute()
    await db.insertInto('piCredentials').values({ ownerId: 'owner', provider: 'pi', ciphertext: 'opaque-pi', revision: 3, updatedAt: now }).execute()
    const old = Object.fromEntries(await Promise.all(['accounts', 'ownerSettings', 'piCredentials', 'threadMessages', 'threadSteering', 'publications'].map(async table =>
      [table, await db.selectFrom(table).selectAll().execute()])))
    const evidence = {
      stories: [
        { id: 's1', sourceRepoPath: '/old/s1', canonicalCommonDir: '/old/s1/.git', canonicalRoot: '/old/s1', storySubdir: 'first' },
        { id: 's2', sourceRepoPath: '/old/s2', canonicalCommonDir: '/old/s2/.git', canonicalRoot: '/old/s2', storySubdir: 'second' },
      ],
      threads: [{ id: 't1', sourceWorktreePath: '/old/t1', worktreePath: '/new/t1', verifiedTarget: null }],
      selectedAccounts: [],
    }
    const plan = await createCatalogPlan(db, { generationId: 'generation-1', observedAt: now, evidence })
    const manifest = { version: 1 as const, catalog: plan, inventory: { fixture: 'synthetic' } }
    const hash = manifestDigest(manifest)
    const migrate = () => migrateCutoverDatabase(db, options.backend, manifest, hash)
    await assert.rejects(migrateCutoverDatabase(db, options.backend, manifest, '0'.repeat(64)), /approved generation digest/)
    // A stale source plan must fail without removing any authoring history.
    await db.updateTable('stories').set({ title: 'changed' }).where('id', '=', 's2').execute()
    await assert.rejects(migrate(), /manifest no longer matches/)
    assert.equal((await db.selectFrom('stories').selectAll().execute()).length, 2)
    for (const [table, rows] of Object.entries(old)) assert.deepEqual(await db.selectFrom(table).selectAll().execute(), rows)
    await db.updateTable('stories').set({ title: 'Story' }).where('id', '=', 's2').execute()
    // Force failure late in the table swap, after dropping the original graph.
    // The entire DDL and dependent history must roll back on both engines.
    await db.schema.createIndex('threads_recent').on('accounts').column('id').execute()
    await assert.rejects(migrate())
    assert.deepEqual((await db.selectFrom('stories').selectAll().orderBy('id').execute()).map(r => r.id), ['s1', 's2'])
    for (const [table, rows] of Object.entries(old)) assert.deepEqual(await db.selectFrom(table).selectAll().execute(), rows)
    const applied = (await sql<{ name: string }>`select name from kysely_migration where name in ('0004_git_connections', '0005_repository_catalog')`.execute(db)).rows
    assert.deepEqual(applied, [])
    const legacy = await db.selectFrom('stories').selectAll().orderBy('id').execute()
    assert.deepEqual(legacy.map(r => r.repoPath), ['/old/s1', '/old/s2'])
    assert.ok(legacy.every(r => r.sourceKind === 'github'))
    await db.schema.dropIndex('threads_recent').execute()
    const partial = new Migrator({ db, provider: { async getMigrations() {
      return { ...migrations, '0004_git_connections': gitConnectionsMigration(now, options.backend) }
    } } })
    const result = await partial.migrateToLatest()
    if (result.error) throw result.error
    await db.updateTable('gitConnections').set({ state: 'disconnected' }).execute()
    await assert.rejects(migrate(), /backfill does not match/)
    await db.updateTable('gitConnections').set({ state: 'connected' }).execute()
    await migrate()
    await migrate() // idempotent verified SQL stage
    // Fresh 0005 creation through the supported disposable schema entrypoint
    // must yield exactly the same relational contract as populated conversion.
    const compareClean = async (cleanOptions: DatabaseOptions) => {
      const clean = await openCutoverSchemaForVerification(cleanOptions)
      try {
        assert.deepEqual(await schemaManifestFor(db, options.backend), await schemaManifestFor(clean.db, options.backend))
        const queries = [
          ['repositories_owner_catalog', "select * from repositories where owner_id='owner' and archived_at is null order by created_at,id"],
          ['stories_repository_catalog', "select * from stories where owner_id='owner' and repository_id='repo' and archived_at is null order by id"],
          ['threads_recent', "select * from threads where owner_id='owner' and story_id='s1' and archived_at is null order by last_accessed_at desc,id desc"],
        ] as const
        for (const target of [clean.db, db]) {
          await target.transaction().execute(async tx => {
            // Tiny fixtures otherwise make a sequential scan cheaper in PG.
            // Verify index eligibility, not a production cost prediction.
            if (options.backend === 'postgres') {
              await sql`set local enable_seqscan=off`.execute(tx)
            }
            for (const [index, query] of queries) {
              const explain = options.backend === 'sqlite' ? 'explain query plan ' : 'explain '
              const plan = await sql.raw(explain + query).execute(tx)
              const rendered = JSON.stringify(plan.rows)
              if (options.backend === 'sqlite') assert.match(rendered, new RegExp(index))
              else {
                // PG can choose another valid owner-leading index on small
                // relations. Exact definitions are compared above; require an
                // owner-bounded index access rather than a particular cost choice.
                assert.match(rendered, /Index (?:Only )?Scan|Bitmap Index Scan/)
                assert.match(rendered, /Index Cond:.*owner_id/)
              }
            }
          })
        }
      } finally { await clean.shared.close() }
    }
    if (options.backend === 'sqlite') await compareClean({ backend: 'sqlite', path: ':memory:' })
    else await withDisposablePostgres(process.env.NT_TEST_PG_URL!, compareClean)


    const repos = await db.selectFrom('repositories').selectAll().execute()
    assert.equal(repos.length, 1)
    assert.equal(repos[0]!.bindingState, 'bound')
    assert.equal(repos[0]!.remoteRepoId, '100')
    const stories = await db.selectFrom('stories').selectAll().orderBy('id').execute()
    assert.deepEqual(stories.map(s => [s.id, s.repositoryId, s.storySubdir]), [['s1', repos[0]!.id, 'first'], ['s2', repos[0]!.id, 'second']])
    assert.equal('sourceKind' in stories[0]!, false)
    const migrated = await db.selectFrom('threads').selectAll().executeTakeFirstOrThrow()
    assert.deepEqual(migrated, { ...thread, worktreePath: '/new/t1', parentThreadId: null,
      forkedFromCheckpointId: null, forkedFromCommitSha: null, publicationTargetBranch: 'release',
      publicationTargetState: 'pinned', lastAccessedAt: null })
    for (const [table, rows] of Object.entries(old)) assert.deepEqual(await db.selectFrom(table).selectAll().execute(), rows)
    const receipt = await db.selectFrom('studioStorageGeneration').selectAll().executeTakeFirstOrThrow()
    assert.equal(receipt.generationId, 'generation-1')
    assert.equal(receipt.manifestSha256, hash)
    await assertAppGeneration(db, { generationId: 'generation-1', manifestSha256: hash, schemaVersion: '0005_repository_catalog' })
    await assert.rejects(assertAppGeneration(db, { generationId: 'other', manifestSha256: hash, schemaVersion: '0005_repository_catalog' }))
    await assert.rejects(migrateDatabase(db), /migration|Migration/)

    await assert.rejects(db.updateTable('threads').set({ publicationTargetState: null }).execute())
    await assert.rejects(db.updateTable('repositories').set({ provider: 'gitlab' }).execute())
    await assert.rejects(db.updateTable('stories').set({ storySubdir: 'first' }).where('id', '=', 's2').execute())
    await assert.rejects(db.deleteFrom('repositories').execute())
    await assert.rejects(db.updateTable('repositories').set({ bindingState: null }).execute())
    await assert.rejects(db.updateTable('repositories').set({ localRepoPath: '/wrong' }).execute())
    await assert.rejects(db.updateTable('stories').set({ initializationBaseSha: 'bad' }).execute())
    await assert.rejects(db.updateTable('stories').set({ storySubdir: 'a//b' }).execute())
    const intent = { ownerId: 'owner', repositoryId: repos[0]!.id, provider: 'github', remoteRepoId: '100', targetBranch: 'main',
      id: 'attempt', proposedSha: 'c'.repeat(40), expectedState: 'empty', state: 'prepared', createdAt: now, updatedAt: now }
    await assert.rejects(db.insertInto('repositoryBootstrapIntents').values({ ...intent, remoteRepoId: 'wrong' }).execute())
    await assert.rejects(db.insertInto('repositoryBootstrapIntents').values({ ...intent, state: 'confirmed' }).execute())
    await db.insertInto('repositoryBootstrapIntents').values(intent).execute()
    await assert.rejects(db.updateTable('repositoryBootstrapIntents').set({ state: 'confirmed', observedSha: 'wrong' }).execute())
    await db.updateTable('repositoryBootstrapIntents').set({ state: 'confirmed', observedSha: intent.proposedSha }).execute()
    await assert.rejects(db.insertInto('repositoryBootstrapIntents').values({ ...intent, id: 'second-attempt' }).execute())
    await assert.rejects(db.updateTable('studioStorageGeneration').set({ singleton: 2 }).execute())
    await assert.rejects(db.updateTable('studioStorageGeneration').set({ schemaVersion: 'other' }).execute())
    await db.deleteFrom('studioStorageGeneration').execute()
    const { singleton: _singleton, ...withoutSingleton } = receipt
    await assert.rejects(db.insertInto('studioStorageGeneration').values(withoutSingleton).execute())
    await db.insertInto('studioStorageGeneration').values(receipt).execute()
    await db.deleteFrom('stories').where('id', '=', 's1').execute()
    for (const table of ['threads', 'threadMessages', 'threadSteering', 'publications']) {
      assert.equal((await db.selectFrom(table).selectAll().execute()).length, 0)
    }
  } finally { await shared.close() }
}
test('SQLite normalizes a populated Repository catalog and preserves all dependent rows', () => upgrade({ backend: 'sqlite', path: ':memory:' }))
const url = process.env.NT_TEST_PG_URL
test('Postgres normalizes a populated Repository catalog and preserves all dependent rows', { skip: !url }, () => withDisposablePostgres(url!, upgrade))
