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

export async function migrateDatabase(db: Kysely<any>) {
  const migrator = new Migrator({ db, provider: { async getMigrations() { return { '0001_initial': initial, '0002_steering_delivery': steeringDelivery } } } })
  const result = await migrator.migrateToLatest()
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
