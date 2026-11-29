import { sql, type Kysely } from 'kysely'
import { Migrator, type Migration } from 'kysely/migration'
import { openSchemaConnection, type DatabaseOptions } from './kysely-connection'

const initial: Migration = {
  async up(db: Kysely<unknown>) {
    await db.schema.createTable('users')
      .addColumn('id', 'text', c => c.primaryKey().notNull())
      .addColumn('email', 'text', c => c.notNull().unique())
      .addColumn('name', 'text', c => c.notNull())
      .addColumn('role', 'text', c => c.notNull())
      .addColumn('createdAt', 'text', c => c.notNull())
      .addColumn('updatedAt', 'text', c => c.notNull()).execute()
    await db.schema.createTable('ownerSettings')
      .addColumn('ownerId', 'text', c => c.primaryKey().notNull().references('users.id').onDelete('cascade'))
      .addColumn('roleProfilesJson', 'text', c => c.notNull())
      .addColumn('defaultBudgetJson', 'text', c => c.notNull())
      .addColumn('updatedAt', 'text', c => c.notNull()).execute()
    await db.schema.createTable('stories')
      .addColumn('id', 'text', c => c.primaryKey().notNull())
      .addColumn('ownerId', 'text', c => c.notNull().references('users.id').onDelete('cascade'))
      .addColumn('title', 'text', c => c.notNull())
      .addColumn('sourceKind', 'text', c => c.notNull().check(sql`source_kind in ('managed', 'local')`))
      .addColumn('repoPath', 'text', c => c.notNull())
      .addColumn('storySubdir', 'text', c => c.notNull())
      .addColumn('createdAt', 'text', c => c.notNull())
      .addColumn('updatedAt', 'text', c => c.notNull())
      .addUniqueConstraint('stories_owner_id_id', ['ownerId', 'id']).execute()
    await db.schema.createTable('threads')
      .addColumn('id', 'text', c => c.primaryKey().notNull())
      .addColumn('storyId', 'text', c => c.notNull())
      .addColumn('ownerId', 'text', c => c.notNull().references('users.id').onDelete('cascade'))
      .addColumn('title', 'text', c => c.notNull())
      .addColumn('branchName', 'text', c => c.notNull())
      .addColumn('worktreePath', 'text', c => c.notNull())
      .addColumn('parentThreadId', 'text')
      .addColumn('forkedFromCheckpointId', 'text')
      .addColumn('forkedFromCommitSha', 'text')
      .addColumn('defaultMode', 'text', c => c.notNull().check(sql`default_mode in ('collaborative', 'autonomous')`))
      .addColumn('roleOverridesJson', 'text', c => c.notNull())
      .addColumn('budgetOverridesJson', 'text', c => c.notNull())
      .addColumn('archivedAt', 'text')
      .addColumn('createdAt', 'text', c => c.notNull())
      .addColumn('updatedAt', 'text', c => c.notNull())
      .addUniqueConstraint('threads_owner_id_id', ['ownerId', 'id'])
      .addForeignKeyConstraint('threads_owner_story', ['ownerId', 'storyId'], 'stories', ['ownerId', 'id'], c => c.onDelete('cascade')).execute()
    await db.schema.createTable('threadMessages')
      .addColumn('id', 'text', c => c.primaryKey().notNull())
      .addColumn('threadId', 'text', c => c.notNull())
      .addColumn('ownerId', 'text', c => c.notNull())
      .addColumn('kind', 'text', c => c.notNull().check(sql`kind in ('author_prompt', 'author_response', 'steering', 'turn_summary', 'system_notice')`))
      .addColumn('body', 'text', c => c.notNull())
      .addColumn('payloadJson', 'text')
      .addColumn('commitSha', 'text')
      .addColumn('createdAt', 'text', c => c.notNull())
      .addForeignKeyConstraint('messages_owner_thread', ['ownerId', 'threadId'], 'threads', ['ownerId', 'id'], c => c.onDelete('cascade')).execute()
    await db.schema.createTable('threadSteering')
      .addColumn('id', 'text', c => c.primaryKey().notNull())
      .addColumn('threadId', 'text', c => c.notNull())
      .addColumn('ownerId', 'text', c => c.notNull())
      .addColumn('message', 'text', c => c.notNull())
      .addColumn('status', 'text', c => c.notNull().check(sql`status in ('pending', 'delivered')`))
      .addColumn('createdAt', 'text', c => c.notNull())
      .addColumn('deliveredAt', 'text')
      .addForeignKeyConstraint('steering_owner_thread', ['ownerId', 'threadId'], 'threads', ['ownerId', 'id'], c => c.onDelete('cascade')).execute()
    await db.schema.createIndex('stories_owner').on('stories').columns(['ownerId', 'createdAt']).execute()
    await db.schema.createIndex('threads_story').on('threads').columns(['ownerId', 'storyId', 'archivedAt']).execute()
    await db.schema.createIndex('messages_thread').on('threadMessages').columns(['ownerId', 'threadId', 'createdAt']).execute()
    await db.schema.createIndex('steering_thread').on('threadSteering').columns(['ownerId', 'threadId', 'status', 'createdAt']).execute()
  },
  async down(db: Kysely<unknown>) {
    for (const name of ['threadSteering', 'threadMessages', 'threads', 'stories', 'ownerSettings', 'users']) {
      await db.schema.dropTable(name).execute()
    }
  },
}

const steeringDelivery: Migration = {
  async up(db) {
    await db.schema.alterTable('threadSteering').addColumn('deliveryId', 'text').execute()
  },
  async down(db) {
    await db.schema.alterTable('threadSteering').dropColumn('deliveryId').execute()
  },
}

// Replace only the constrained column, not the parent table: SQLite would
// cascade-delete dependent Threads if the Stories table were dropped.
const multiUser: Migration = {
  async up(db) {
    await db.schema.alterTable('stories').addColumn('nextSourceKind', 'text', c => c.notNull().defaultTo('managed')
      .check(sql`next_source_kind in ('managed', 'local', 'github', 'gitlab')`)).execute()
    await sql`update stories set next_source_kind = source_kind`.execute(db)
    await db.schema.alterTable('stories').dropColumn('sourceKind').execute()
    await db.schema.alterTable('stories').renameColumn('nextSourceKind', 'sourceKind').execute()
    for (const column of ['remoteRepoId', 'remoteFullName', 'defaultBranch'])
      await db.schema.alterTable('stories').addColumn(column, 'text').execute()
    await db.schema.alterTable('threads').addColumn('baseSha', 'text').execute()
    await db.schema.alterTable('users').addColumn('emailVerified', 'integer', c => c.notNull().defaultTo(0)).execute()
    await db.schema.alterTable('users').addColumn('image', 'text').execute()
    await db.schema.createTable('sessions')
      .addColumn('id', 'text', c => c.primaryKey().notNull())
      .addColumn('userId', 'text', c => c.notNull().references('users.id').onDelete('cascade'))
      .addColumn('token', 'text', c => c.notNull().unique())
      .addColumn('expiresAt', 'text', c => c.notNull())
      .addColumn('createdAt', 'text', c => c.notNull())
      .addColumn('updatedAt', 'text', c => c.notNull())
      .addColumn('ipAddress', 'text').addColumn('userAgent', 'text').execute()
    await db.schema.createTable('accounts')
      .addColumn('id', 'text', c => c.primaryKey().notNull())
      .addColumn('userId', 'text', c => c.notNull().references('users.id').onDelete('cascade'))
      .addColumn('accountId', 'text', c => c.notNull())
      .addColumn('providerId', 'text', c => c.notNull())
      .addColumn('accessToken', 'text').addColumn('refreshToken', 'text').addColumn('idToken', 'text')
      .addColumn('accessTokenExpiresAt', 'text').addColumn('refreshTokenExpiresAt', 'text')
      .addColumn('scope', 'text').addColumn('password', 'text')
      .addColumn('createdAt', 'text', c => c.notNull()).addColumn('updatedAt', 'text', c => c.notNull())
      .addUniqueConstraint('accounts_provider_account', ['providerId', 'accountId']).execute()
    await db.schema.createTable('verifications')
      .addColumn('id', 'text', c => c.primaryKey().notNull())
      .addColumn('identifier', 'text', c => c.notNull()).addColumn('value', 'text', c => c.notNull())
      .addColumn('expiresAt', 'text', c => c.notNull())
      .addColumn('createdAt', 'text', c => c.notNull()).addColumn('updatedAt', 'text', c => c.notNull()).execute()
    await db.schema.createTable('rateLimits')
      .addColumn('id', 'text', c => c.primaryKey().notNull())
      .addColumn('key', 'text', c => c.notNull().unique())
      .addColumn('count', 'integer', c => c.notNull())
      .addColumn('lastRequest', 'bigint', c => c.notNull()).execute()
    await db.schema.createIndex('sessions_user').on('sessions').column('userId').execute()
    await db.schema.createIndex('accounts_user').on('accounts').column('userId').execute()
    await db.schema.createIndex('verifications_identifier').on('verifications').column('identifier').execute()
    await db.schema.createTable('piCredentials')
      .addColumn('ownerId', 'text', c => c.notNull().references('users.id').onDelete('cascade'))
      .addColumn('provider', 'text', c => c.notNull())
      .addColumn('ciphertext', 'text', c => c.notNull())
      .addColumn('revision', 'integer', c => c.notNull().defaultTo(0))
      .addColumn('updatedAt', 'text', c => c.notNull())
      .addPrimaryKeyConstraint('pi_credentials_pk', ['ownerId', 'provider']).execute()
    await db.schema.createTable('publications')
      .addColumn('id', 'text', c => c.primaryKey().notNull())
      .addColumn('ownerId', 'text', c => c.notNull())
      .addColumn('threadId', 'text', c => c.notNull())
      .addColumn('provider', 'text', c => c.notNull().check(sql`provider in ('github', 'gitlab')`))
      .addColumn('remoteBranch', 'text', c => c.notNull()).addColumn('targetBranch', 'text', c => c.notNull())
      .addColumn('headSha', 'text', c => c.notNull())
      .addColumn('phase', 'text', c => c.notNull().check(sql`phase in ('pending', 'linked')`))
      .addColumn('number', 'integer').addColumn('url', 'text')
      .addColumn('createdAt', 'text', c => c.notNull()).addColumn('updatedAt', 'text', c => c.notNull())
      .addUniqueConstraint('publications_owner_thread', ['ownerId', 'threadId'])
      .addForeignKeyConstraint('publications_thread', ['ownerId', 'threadId'], 'threads', ['ownerId', 'id'], c => c.onDelete('cascade')).execute()
  },
}

const migrations = { '0001_initial': initial, '0002_steering_delivery': steeringDelivery, '0003_multi_user': multiUser }
function studioMigrator(db: Kysely<any>) {
  return new Migrator({ db, provider: { async getMigrations() { return migrations } } })
}
export async function assertDatabaseReady(db: Kysely<any>) {
  const applied = (await sql<{ name: string }>`select name from kysely_migration order by name`.execute(db)).rows.map(row => row.name)
  if (applied.join(',') !== Object.keys(migrations).join(','))
    throw new Error('Studio database schema is not current; run init.')
}
export async function migrateDatabase(db: Kysely<any>, target?: string) {
  const migrator = studioMigrator(db)
  const result = await (target ? migrator.migrateTo(target) : migrator.migrateToLatest())
  if (result.error) throw result.error
}

export async function openMigratedDatabase(options: DatabaseOptions) {
  const connection = openSchemaConnection(options)
  try {
    await migrateDatabase(connection.db)
    return connection
  } catch (error) {
    await connection.shared.close()
    throw error
  }
}

/** Compose roles never invoke the migration writer; local development retains automatic setup. */
export async function openRuntimeDatabase(options: DatabaseOptions, managed = process.env.NT_INIT_MANAGED === '1') {
  if (!managed) return openMigratedDatabase(options)
  const connection = openSchemaConnection(options.backend === 'sqlite' ? { ...options, fileMustExist: true } : options)
  try {
    await assertDatabaseReady(connection.db)
    return connection
  } catch (error) {
    await connection.shared.close()
    throw error
  }
}
