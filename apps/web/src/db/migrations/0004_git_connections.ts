import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import type { Migration } from 'kysely/migration'
import { identityText, type MigrationBackend } from './cutover-column'

const namespace = Buffer.from('29a8140461284d079282eac556fe8237', 'hex')

/** Stable identity shared by the offline manifest and migration. */
export function cutoverIdentity(key: readonly string[]): string {
  const bytes = createHash('sha1').update(namespace).update(JSON.stringify(key), 'utf8').digest().subarray(0, 16)
  bytes[6] = (bytes[6]! & 0x0f) | 0x50
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

function validInstant(value: string): boolean {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value
}

async function expectedConnections(db: Kysely<any>, observedAt: string) {
  if (!validInstant(observedAt)) throw new Error('Invalid Git connection backfill observation time')
  // Select only evidence of grants, not token bytes, even in memory.
  const accounts = await db.selectFrom('accounts').select([
    'id', 'userId', 'providerId', 'accountId', 'createdAt', 'updatedAt',
    'accessTokenExpiresAt', 'refreshTokenExpiresAt',
    sql<number>`case when access_token is not null and access_token <> '' then 1 else 0 end`.as('hasAccess'),
    sql<number>`case when refresh_token is not null and refresh_token <> '' then 1 else 0 end`.as('hasRefresh'),
  ]).where('providerId', 'in', ['github', 'gitlab']).orderBy('id').execute()
  const ids = new Set<string>()
  const usable = (exists: number, expiry: string | null) =>
    exists === 1 && (expiry === null || (/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(expiry) && Date.parse(expiry) > Date.parse(observedAt)))
  return accounts.map(account => {
    if (!account.id || !account.userId || !account.accountId) throw new Error('Invalid legacy Git account identity')
    const id = cutoverIdentity(['connection', account.userId, account.providerId, account.accountId])
    if (ids.has(id)) throw new Error('Git connection backfill identity collision')
    ids.add(id)
    return {
      id, ownerId: account.userId, provider: account.providerId, providerAccountId: account.accountId,
      authorizationSource: 'login', loginAccountId: account.id,
      state: usable(account.hasAccess, account.accessTokenExpiresAt) || usable(account.hasRefresh, account.refreshTokenExpiresAt)
        ? 'connected' : 'reauthorize',
      displayIdentity: null, ciphertext: null, accessExpiresAt: null, refreshExpiresAt: null,
      revision: 0, refreshLeaseId: null, refreshLeaseExpiresAt: null,
      createdAt: account.createdAt, updatedAt: account.updatedAt,
    }
  })
}

/** A 0004-only state may be resumed only when it is the exact deterministic
 * backfill from the unchanged source. No independent grants can exist yet. */
export async function assertConnectionBackfill(db: Kysely<any>, observedAt: string) {
  const expected = await expectedConnections(db, observedAt)
  const actual = await db.selectFrom('gitConnections').selectAll().execute()
  const byId = new Map(actual.map(row => [row.id, row]))
  if (actual.length !== expected.length || expected.some(row => {
    const stored = byId.get(row.id)
    return !stored || Object.entries(row).some(([key, value]) => stored[key] !== value)
  })) throw new Error('0004-only Git connection backfill does not match the reviewed source; restore the coordinated backup')
}

/** The immutable maintenance plan supplies the observation time, never the
 * migration process clock. No provider requests or credential decryption. */
export function gitConnectionsMigration(observedAt: string, backend: MigrationBackend): Migration {
  if (!validInstant(observedAt)) throw new Error('Invalid Git connection backfill observation time')
  return {
    async up(db) {
      await db.schema.createIndex('accounts_git_identity').unique().on('accounts')
        .columns(['userId', 'providerId', 'accountId', 'id']).execute()
      await db.schema.createTable('gitConnections')
        .addColumn('id', identityText(backend), c => c.notNull())
        .addColumn('ownerId', identityText(backend), c => c.notNull())
        .addColumn('provider', identityText(backend), c => c.notNull())
        .addColumn('providerAccountId', identityText(backend), c => c.notNull())
        .addColumn('displayIdentity', 'text')
        .addColumn('authorizationSource', identityText(backend), c => c.notNull())
        .addColumn('state', identityText(backend), c => c.notNull())
        .addColumn('loginAccountId', identityText(backend))
        .addColumn('ciphertext', 'text')
        .addColumn('accessExpiresAt', 'text')
        .addColumn('refreshExpiresAt', 'text')
        .addColumn('revision', 'integer', c => c.notNull().defaultTo(0))
        .addColumn('refreshLeaseId', identityText(backend))
        .addColumn('refreshLeaseExpiresAt', 'text')
        .addColumn('createdAt', 'text', c => c.notNull())
        .addColumn('updatedAt', 'text', c => c.notNull())
        .addPrimaryKeyConstraint('git_connections_pk', ['id'])
        .addForeignKeyConstraint('git_connections_owner', ['ownerId'], 'users', ['id'], c => c.onDelete('cascade'))
        .addUniqueConstraint('git_connections_identity', ['ownerId', 'provider', 'providerAccountId'])
        .addUniqueConstraint('git_connections_owner_provider_id', ['ownerId', 'provider', 'id'])
        .addForeignKeyConstraint('git_connections_login_account', ['ownerId', 'provider', 'providerAccountId', 'loginAccountId'],
          'accounts', ['userId', 'providerId', 'accountId', 'id'], c => c.onDelete('restrict'))
        .addCheckConstraint('git_connections_provider', sql`provider in ('github', 'gitlab')`)
        .addCheckConstraint('git_connections_source', sql`authorization_source in ('login', 'independent')`)
        .addCheckConstraint('git_connections_state', sql`state in ('connected', 'reauthorize', 'disconnected')`)
        .addCheckConstraint('git_connections_credential_source', sql`
          (authorization_source = 'login' and login_account_id is not null
            and ciphertext is null and access_expires_at is null and refresh_expires_at is null
            and refresh_lease_id is null and refresh_lease_expires_at is null)
          or (authorization_source = 'independent' and login_account_id is null and
            ((state = 'connected' and ciphertext is not null)
              or (state in ('reauthorize', 'disconnected') and ciphertext is null
                and access_expires_at is null and refresh_expires_at is null)))`)
        .addCheckConstraint('git_connections_lease', sql`
          (refresh_lease_id is null and refresh_lease_expires_at is null)
          or (refresh_lease_id is not null and refresh_lease_expires_at is not null
            and authorization_source = 'independent' and state = 'connected')`)
        .addCheckConstraint('git_connections_revision', sql`revision >= 0 and revision <= 2147483647 and revision = cast(revision as integer)`)
        .execute()
      await db.schema.createIndex('git_connections_owner_state').on('gitConnections')
        .columns(['ownerId', 'state', 'provider']).execute()

      for (const row of await expectedConnections(db, observedAt))
        await db.insertInto('gitConnections').values(row).execute()
    },
    async down() {
      throw new Error('0004_git_connections is forward-only; restore the coordinated maintenance backup')
    },
  }
}
