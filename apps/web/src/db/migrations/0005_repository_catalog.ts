import { maintenanceBoundary } from '../maintenance/boundary'
import { sql, type Kysely } from 'kysely'
import type { Migration } from 'kysely/migration'
import { canonicalManifestJson, verifyCatalogPlan, type CatalogPlan } from './catalog-plan'
import { assertConnectionBackfill } from './0004_git_connections'
import { identityText, type MigrationBackend } from './cutover-column'

type Backend = MigrationBackend
type Db = Kysely<any>

async function createRepositories(db: Db, backend: Backend) {
  await db.schema.createTable('repositories')
    .addColumn('id', identityText(backend), c => c.notNull())
    .addColumn('ownerId', identityText(backend), c => c.notNull())
    .addColumn('sourceKind', identityText(backend), c => c.notNull())
    .addColumn('provider', identityText(backend))
    .addColumn('remoteRepoId', identityText(backend))
    .addColumn('remoteFullName', 'text')
    .addColumn('defaultBranch', 'text')
    .addColumn('connectionId', identityText(backend))
    .addColumn('bindingState', identityText(backend))
    .addColumn('localRepoPath', identityText(backend))
    .addColumn('localCommonDir', identityText(backend))
    .addColumn('createdAt', 'text', c => c.notNull())
    .addColumn('updatedAt', 'text', c => c.notNull())
    .addColumn('archivedAt', 'text')
    .addPrimaryKeyConstraint('repositories_pk', ['id'])
    .addForeignKeyConstraint('repositories_owner', ['ownerId'], 'users', ['id'], c => c.onDelete('cascade'))
    .addUniqueConstraint('repositories_owner_id', ['ownerId', 'id'])
    .addUniqueConstraint('repositories_remote_identity', ['ownerId', 'provider', 'remoteRepoId'])
    .addUniqueConstraint('repositories_local_root', ['ownerId', 'localRepoPath'])
    .addUniqueConstraint('repositories_local_common', ['ownerId', 'localCommonDir'])
    .addUniqueConstraint('repositories_bootstrap_identity', ['ownerId', 'id', 'provider', 'remoteRepoId'])
    .addForeignKeyConstraint('repositories_connection', ['ownerId', 'provider', 'connectionId'],
      'gitConnections', ['ownerId', 'provider', 'id'], c => c.onDelete('restrict'))
    .addCheckConstraint('repositories_source', sql`
      (source_kind = 'remote' and provider is not null and provider in ('github', 'gitlab')
        and remote_repo_id is not null and remote_repo_id <> ''
        and local_repo_path is null and local_common_dir is null
        and binding_state is not null
        and ((binding_state = 'bound' and connection_id is not null)
          or (binding_state = 'unresolved' and connection_id is null)))
      or (source_kind = 'managed' and provider is null and remote_repo_id is null
        and remote_full_name is null and default_branch is null and connection_id is null
        and binding_state is null and local_repo_path is null and local_common_dir is null)
      or (source_kind = 'local' and provider is null and remote_repo_id is null
        and remote_full_name is null and default_branch is null and connection_id is null
        and binding_state is null and local_repo_path is not null and local_repo_path <> ''
        and local_common_dir is not null and local_common_dir <> '')`)
    .execute()
  await db.schema.createIndex('repositories_owner_catalog').on('repositories').columns(['ownerId', 'archivedAt', 'createdAt', 'id']).execute()
  await db.schema.createIndex('repositories_bound_connection').on('repositories').columns(['ownerId', 'provider', 'connectionId']).execute()
}

async function createBootstrapAndReceipt(db: Db, backend: Backend) {
  await db.schema.createTable('repositoryBootstrapIntents')
    .addColumn('ownerId', identityText(backend), c => c.notNull())
    .addColumn('repositoryId', identityText(backend), c => c.notNull())
    .addColumn('provider', identityText(backend), c => c.notNull())
    .addColumn('remoteRepoId', identityText(backend), c => c.notNull())
    .addColumn('targetBranch', identityText(backend), c => c.notNull())
    .addColumn('id', identityText(backend), c => c.notNull())
    .addColumn('proposedSha', 'text', c => c.notNull())
    .addColumn('expectedState', identityText(backend), c => c.notNull())
    .addColumn('state', identityText(backend), c => c.notNull())
    .addColumn('observedSha', 'text')
    .addColumn('createdAt', 'text', c => c.notNull())
    .addColumn('updatedAt', 'text', c => c.notNull())
    .addPrimaryKeyConstraint('repository_bootstrap_intents_pk', ['ownerId', 'repositoryId'])
    .addUniqueConstraint('repository_bootstrap_attempt', ['id'])
    .addForeignKeyConstraint('repository_bootstrap_intents_owner', ['ownerId'], 'users', ['id'], c => c.onDelete('cascade'))
    .addForeignKeyConstraint('repository_bootstrap_identity', ['ownerId', 'repositoryId', 'provider', 'remoteRepoId'],
      'repositories', ['ownerId', 'id', 'provider', 'remoteRepoId'], c => c.onDelete('restrict'))
    .addCheckConstraint('repository_bootstrap_expected', sql`expected_state = 'empty'`)
    .addCheckConstraint('repository_bootstrap_provider', sql`provider in ('github', 'gitlab')`)
    .addCheckConstraint('repository_bootstrap_lifecycle', sql`state in ('prepared', 'pushing', 'uncertain', 'confirmed', 'conflict', 'abandoned')`)
    .addCheckConstraint('repository_bootstrap_confirmed', sql`state <> 'confirmed' or (observed_sha is not null and observed_sha = proposed_sha)`)
    .execute()
  await db.schema.createIndex('repository_bootstrap_state').on('repositoryBootstrapIntents').columns(['ownerId', 'state', 'updatedAt']).execute()
  const receipt = db.schema.createTable('studioStorageGeneration')
    .addColumn('singleton', 'integer', c => c.notNull())
    .addColumn('generationId', identityText(backend), c => c.notNull())
    .addColumn('manifestSha256', identityText(backend), c => c.notNull())
    .addColumn('schemaVersion', identityText(backend), c => c.notNull())
    .addColumn('createdAt', 'text', c => c.notNull())
    .addPrimaryKeyConstraint('studio_storage_generation_pk', ['singleton'])
    .addCheckConstraint('studio_storage_generation_singleton', sql`singleton = 1`)
    .addCheckConstraint('studio_storage_generation_version', sql`schema_version = '0005_repository_catalog'`)
  // SQLite's INTEGER PRIMARY KEY otherwise generates a rowid when omitted.
  await (backend === 'sqlite' ? receipt.modifyEnd(sql`without rowid`) : receipt).execute()
}

/** PostgreSQL backs unique constraints with schema-scoped index names.
 * Keep these temporary only while both graphs exist. SQLite constraints are
 * table-scoped, so use their final names from the outset. */
function shadowNames(backend: Backend) {
  const renames: { table: string; temporary: string; final: string }[] = []
  return {
    name(table: string, final: string) {
      if (backend === 'sqlite') return final
      const temporary = final + '_m4'
      renames.push({ table, temporary, final })
      return temporary
    },
    async finalize(db: Db) {
      for (const { table, temporary, final } of renames) {
        await sql`alter table ${sql.table(table)} rename constraint ${sql.id(temporary)} to ${sql.id(final)}`.execute(db)
      }
    },
  }
}
async function createShadowGraph(db: Db, backend: Backend, names: ReturnType<typeof shadowNames>) {
  await db.schema.createTable('storiesNext')
    .addColumn('id', identityText(backend), c => c.notNull())
    .addColumn('ownerId', identityText(backend), c => c.notNull())
    .addColumn('repositoryId', identityText(backend), c => c.notNull())
    .addColumn('title', 'text', c => c.notNull())
    .addColumn('storySubdir', identityText(backend), c => c.notNull())
    .addColumn('initializationSha', 'text')
    .addColumn('initializationBaseSha', 'text')
    .addColumn('initializationTargetBranch', 'text')
    .addColumn('createdAt', 'text', c => c.notNull())
    .addColumn('updatedAt', 'text', c => c.notNull())
    .addColumn('archivedAt', 'text')
    .addPrimaryKeyConstraint(names.name('stories', 'stories_pk'), ['id'])
    .addUniqueConstraint(names.name('stories', 'stories_owner_id_id'), ['ownerId', 'id'])
    .addUniqueConstraint(names.name('stories', 'stories_repository_directory'), ['ownerId', 'repositoryId', 'storySubdir'])
    .addForeignKeyConstraint('stories_owner', ['ownerId'], 'users', ['id'], c => c.onDelete('cascade'))
    .addForeignKeyConstraint('stories_repository', ['ownerId', 'repositoryId'], 'repositories', ['ownerId', 'id'], c => c.onDelete('restrict'))
    .addCheckConstraint('stories_initialization', sql`
      (initialization_sha is null and initialization_base_sha is null and initialization_target_branch is null)
      or (initialization_sha is not null and
        ((initialization_base_sha is null and initialization_target_branch is null)
          or (initialization_base_sha is not null and initialization_target_branch is not null)))`)
    .addCheckConstraint('stories_path_shape', sql`story_subdir = '' or
      (story_subdir not like '/%' and story_subdir not like '%/' and story_subdir not like '%//%')`)
    .execute()
  await db.schema.createTable('threadsNext')
    .addColumn('id', identityText(backend), c => c.notNull())
    .addColumn('storyId', identityText(backend), c => c.notNull())
    .addColumn('ownerId', identityText(backend), c => c.notNull())
    .addColumn('title', 'text', c => c.notNull())
    .addColumn('branchName', identityText(backend), c => c.notNull())
    .addColumn('worktreePath', identityText(backend), c => c.notNull())
    .addColumn('parentThreadId', identityText(backend))
    .addColumn('forkedFromCheckpointId', 'text')
    .addColumn('forkedFromCommitSha', 'text')
    .addColumn('baseSha', 'text')
    .addColumn('defaultMode', 'text', c => c.notNull().check(sql`default_mode in ('collaborative', 'autonomous')`))
    .addColumn('roleOverridesJson', 'text', c => c.notNull())
    .addColumn('budgetOverridesJson', 'text', c => c.notNull())
    .addColumn('publicationTargetBranch', identityText(backend))
    .addColumn('publicationTargetState', identityText(backend))
    .addColumn('archivedAt', 'text')
    .addColumn('lastAccessedAt', 'text')
    .addColumn('createdAt', 'text', c => c.notNull())
    .addColumn('updatedAt', 'text', c => c.notNull())
    .addPrimaryKeyConstraint(names.name('threads', 'threads_pk'), ['id'])
    .addUniqueConstraint(names.name('threads', 'threads_owner_id_id'), ['ownerId', 'id'])
    .addUniqueConstraint(names.name('threads', 'threads_worktree_path'), ['worktreePath'])
    .addForeignKeyConstraint('threads_owner', ['ownerId'], 'users', ['id'], c => c.onDelete('cascade'))
    .addForeignKeyConstraint('threads_owner_story', ['ownerId', 'storyId'], 'storiesNext', ['ownerId', 'id'], c => c.onDelete('cascade'))
    .addCheckConstraint('threads_target', sql`
      (publication_target_state is null and publication_target_branch is null)
      or (publication_target_state is not null and
        ((publication_target_state = 'pinned' and publication_target_branch is not null and publication_target_branch <> '')
          or (publication_target_state = 'unresolved' and publication_target_branch is null)))`)
    .execute()
  await db.schema.createTable('threadMessagesNext')
    .addColumn('id', 'text', c => c.notNull())
    .addColumn('threadId', 'text', c => c.notNull())
    .addColumn('ownerId', 'text', c => c.notNull())
    .addColumn('kind', 'text', c => c.notNull().check(sql`kind in ('author_prompt', 'author_response', 'steering', 'turn_summary', 'system_notice')`))
    .addColumn('body', 'text', c => c.notNull())
    .addColumn('payloadJson', 'text')
    .addColumn('commitSha', 'text')
    .addColumn('createdAt', 'text', c => c.notNull())
    .addPrimaryKeyConstraint(names.name('thread_messages', 'thread_messages_pkey'), ['id'])
    .addForeignKeyConstraint('messages_owner_thread', ['ownerId', 'threadId'], 'threadsNext', ['ownerId', 'id'], c => c.onDelete('cascade'))
    .execute()
  await db.schema.createTable('threadSteeringNext')
    .addColumn('id', 'text', c => c.notNull())
    .addColumn('threadId', 'text', c => c.notNull())
    .addColumn('ownerId', 'text', c => c.notNull())
    .addColumn('message', 'text', c => c.notNull())
    .addColumn('status', 'text', c => c.notNull().check(sql`status in ('pending', 'delivered')`))
    .addColumn('createdAt', 'text', c => c.notNull())
    .addColumn('deliveredAt', 'text')
    .addColumn('deliveryId', 'text')
    .addPrimaryKeyConstraint(names.name('thread_steering', 'thread_steering_pkey'), ['id'])
    .addForeignKeyConstraint('steering_owner_thread', ['ownerId', 'threadId'], 'threadsNext', ['ownerId', 'id'], c => c.onDelete('cascade'))
    .execute()
  await db.schema.createTable('publicationsNext')
    .addColumn('id', 'text', c => c.notNull())
    .addColumn('ownerId', 'text', c => c.notNull())
    .addColumn('threadId', 'text', c => c.notNull())
    .addColumn('provider', 'text', c => c.notNull().check(sql`provider in ('github', 'gitlab')`))
    .addColumn('remoteBranch', 'text', c => c.notNull())
    .addColumn('targetBranch', 'text', c => c.notNull())
    .addColumn('headSha', 'text', c => c.notNull())
    .addColumn('phase', 'text', c => c.notNull().check(sql`phase in ('pending', 'linked')`))
    .addColumn('number', 'integer')
    .addColumn('url', 'text')
    .addColumn('createdAt', 'text', c => c.notNull())
    .addColumn('updatedAt', 'text', c => c.notNull())
    .addPrimaryKeyConstraint(names.name('publications', 'publications_pkey'), ['id'])
    .addUniqueConstraint(names.name('publications', 'publications_owner_thread'), ['ownerId', 'threadId'])
    .addForeignKeyConstraint('publications_thread', ['ownerId', 'threadId'], 'threadsNext', ['ownerId', 'id'], c => c.onDelete('cascade'))
    .execute()
}

const children = [
  { table: 'threadMessages', next: 'threadMessagesNext', columns: ['id', 'threadId', 'ownerId', 'kind', 'body', 'payloadJson', 'commitSha', 'createdAt'] },
  { table: 'threadSteering', next: 'threadSteeringNext', columns: ['id', 'threadId', 'ownerId', 'message', 'status', 'createdAt', 'deliveredAt', 'deliveryId'] },
  { table: 'publications', next: 'publicationsNext', columns: ['id', 'ownerId', 'threadId', 'provider', 'remoteBranch', 'targetBranch', 'headSha', 'phase', 'number', 'url', 'createdAt', 'updatedAt'] },
] as const

async function copyAndVerifyChildren(db: Db) {
  for (const { table, next, columns } of children) {
    await db.insertInto(next).columns([...columns]).expression(db.selectFrom(table).select([...columns])).execute()
    const original = db.selectFrom(table).select([...columns])
    const copied = db.selectFrom(next).select([...columns])
    if ((await original.except(copied).limit(1).execute()).length ||
      (await copied.except(original).limit(1).execute()).length)
      throw new Error('Catalog cutover failed to preserve ' + table)
  }
}
async function checkIntegrity(db: Db, backend: Backend) {
  if (backend === 'sqlite') {
    if ((await sql`pragma foreign_key_check`.execute(db)).rows.length) throw new Error('Catalog cutover: SQLite foreign key check failed')
    const result = (await sql<Record<string, string>>`pragma integrity_check`.execute(db)).rows
    if (result.length !== 1 || Object.values(result[0]!)[0] !== 'ok') throw new Error('Catalog cutover: SQLite integrity check failed')
  } else {
    if ((await sql`select 1 from pg_constraint c join pg_namespace n on n.oid = c.connamespace
      where n.nspname = current_schema() and not c.convalidated limit 1`.execute(db)).rows.length)
      throw new Error('Catalog cutover: unvalidated PostgreSQL constraint')
  }
}
async function finalizeGraph(db: Db, names: ReturnType<typeof shadowNames>) {
  // No CASCADE and no disabling FK enforcement: remove only the old graph,
  // leaf-first, after verification of the complete replacement graph.
  for (const table of ['publications', 'threadSteering', 'threadMessages', 'threads', 'stories'])
    await db.schema.dropTable(table).execute()
  for (const table of ['stories', 'threads', 'threadMessages', 'threadSteering', 'publications'])
    await db.schema.alterTable(table + 'Next').renameTo(table).execute()
  await names.finalize(db)
  const indexes = [
    ['stories_owner_catalog', 'stories', ['ownerId', 'archivedAt', 'createdAt', 'id']],
    ['stories_repository_catalog', 'stories', ['ownerId', 'repositoryId', 'archivedAt', 'id']],
    ['threads_story', 'threads', ['ownerId', 'storyId', 'archivedAt']],
    ['threads_recent', 'threads', ['ownerId', 'storyId', 'archivedAt', 'lastAccessedAt', 'id']],
    ['threads_owner_recent', 'threads', ['ownerId', 'archivedAt', 'lastAccessedAt', 'id']],
    ['threads_owner_activity', 'threads', ['ownerId', 'archivedAt', 'updatedAt', 'id']],
    ['messages_thread', 'threadMessages', ['ownerId', 'threadId', 'createdAt']],
    ['steering_thread', 'threadSteering', ['ownerId', 'threadId', 'status', 'createdAt']],
  ] as const
  for (const [name, table, columns] of indexes)
    await db.schema.createIndex(name).on(table).columns([...columns]).execute()
}

/** Maintenance-only. The entire shadow-table graph and receipt are committed
 * together by the Kysely migrator, not by independent transactions. */
export function repositoryCatalogMigration(backend: Backend, plan: CatalogPlan, manifestSha256: string): Migration {
  if (!/^[a-f0-9]{64}$/.test(manifestSha256)) throw new Error('Invalid reviewed manifest SHA-256')
  return {
    async up(db) {
      const rows = await verifyCatalogPlan(db, plan)
      await assertConnectionBackfill(db, plan.observedAt)
      await createRepositories(db, backend)
      await createBootstrapAndReceipt(db, backend)
      const names = shadowNames(backend)
      await createShadowGraph(db, backend, names)
      maintenanceBoundary('sql:shadow-graph')
      for (const row of rows.repositories) await db.insertInto('repositories').values(row).execute()
      for (const row of rows.stories) await db.insertInto('storiesNext').values(row).execute()
      for (const row of rows.threads) await db.insertInto('threadsNext').values(row).execute()
      // Verify the complete transformed parent rows, not just their counts,
      // before removing any source table. ID ordering is byte-stable across engines.
      for (const [table, expected] of [
        ['repositories', rows.repositories], ['storiesNext', rows.stories], ['threadsNext', rows.threads],
      ] as const) {
        const actual = await db.selectFrom(table).selectAll().execute()
        const ordered = (values: readonly { id: string }[]) =>
          [...values].sort((a, b) => String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0)
        if (canonicalManifestJson(ordered(actual as { id: string }[])) !== canonicalManifestJson(ordered(expected)))
          throw new Error('Catalog cutover: transformed row mismatch for ' + table)
      }
      await copyAndVerifyChildren(db)
      await checkIntegrity(db, backend)
      await finalizeGraph(db, names)
      await checkIntegrity(db, backend)
      maintenanceBoundary('sql:before-receipt')
      await db.insertInto('studioStorageGeneration').values({ singleton: 1, generationId: plan.generationId,
        manifestSha256, schemaVersion: '0005_repository_catalog', createdAt: plan.observedAt }).execute()
    },
    async down() {
      throw new Error('0005_repository_catalog is forward-only; restore the coordinated maintenance backup')
    },
  }
}
