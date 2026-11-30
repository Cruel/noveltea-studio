import { createHash, randomUUID } from 'node:crypto'
import { statfsSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { Pool, type PoolClient } from 'pg'
import { manifestDigest } from '../migrations/catalog-plan'
import { canonicalDirectory, type PostgresBackupReceipt } from './backup'

export interface PostgresMaintenanceOptions {
  /** Source runtime role. Admin URL must address a different database on
   * the same PostgreSQL cluster with CREATEDB/role administration rights. */
  sourceUrl: string
  adminUrl: string
  storagePath: string
  grantController?: boolean
}
export const ident = (value: string) => '"' + value.replaceAll('"', '""') + '"'
const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'"
const qualified = (schema: string, name: string) => ident(schema) + '.' + ident(name)
function fail(reason: string): never { throw new Error('PostgreSQL cutover: ' + reason) }
function databaseName(url: string) {
  const name = decodeURIComponent(new URL(url).pathname.slice(1))
  if (!name || name.includes('/') || name.length > 63) fail('invalid database name')
  return name
}
export function databaseUrl(url: string, database: string) {
  const parsed = new URL(url); parsed.pathname = '/' + encodeURIComponent(database)
  parsed.searchParams.delete('options')
  return parsed.toString()
}
export function maintenanceDatabaseName(generation: string, kind: 'backup' | 'stage' | 'restore' | 'previous') {
  return 'studio_m4_' + createHash('sha256').update(generation).digest('hex').slice(0, 12) + '_' + kind +
    ('_' + randomUUID().replaceAll('-', '').slice(0, 12))
}
export function sourceDatabase(options: PostgresMaintenanceOptions) {
  const source = new URL(options.sourceUrl), admin = new URL(options.adminUrl)
  if (!['postgres:', 'postgresql:'].includes(source.protocol) || !['postgres:', 'postgresql:'].includes(admin.protocol) ||
    source.host !== admin.host || source.searchParams.has('options') || admin.searchParams.has('options'))
    fail('source and admin must use the same explicit cluster without search-path overrides')
  const name = databaseName(options.sourceUrl)
  if (['postgres', 'template0', 'template1'].includes(name) || databaseName(options.adminUrl) === name)
    fail('source must be distinct from the administrative database')
  return name
}
export async function withAdmin<T>(options: PostgresMaintenanceOptions, run: (admin: Pool) => Promise<T>) {
  sourceDatabase(options)
  const admin = new Pool({ connectionString: options.adminUrl, max: 1 })
  try { return await run(admin) } finally { await admin.end() }
}
export async function assertNoSessions(admin: Pool | PoolClient, database: string) {
  // pg Pool.end() closes the client socket before the server necessarily
  // removes its backend record. Wait for normal disconnect/autovacuum exit,
  // never terminate an unknown backend or proceed while it is connected.
  for (let attempt = 0; attempt <= 40; attempt++) {
    const active = await admin.query('select pid from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()', [database])
    if (!active.rowCount) return
    if (attempt < 40) await delay(50)
  }
  fail('database still has connected sessions')
}
export async function allowConnections(admin: Pool | PoolClient, database: string, allow: boolean) {
  await assertNoSessions(admin, database)
  await admin.query('alter database ' + ident(database) + ' allow_connections ' + (allow ? 'true' : 'false'))
  await assertNoSessions(admin, database)
}
type DbMetadata = Pick<PostgresBackupReceipt, 'owner' | 'databaseAcl' | 'settings' | 'grants' | 'connectionLimit'>
export async function databaseMetadata(admin: Pool, database: string): Promise<DbMetadata> {
  const result = await admin.query<{ owner: string; databaseAcl: string | null; connectionLimit: number; tablespace: string }>(
    'select pg_get_userbyid(datdba) owner, datacl::text "databaseAcl", datconnlimit "connectionLimit", spcname tablespace from pg_database join pg_tablespace on dattablespace = pg_tablespace.oid where datname = $1', [database])
  const row = result.rows[0]
  if (!row || row.tablespace !== 'pg_default') fail('source database missing or uses an unreviewed tablespace')
  const grants = (await admin.query<DbMetadata['grants'][number]>(`
    select case when a.grantee=0 then null else pg_get_userbyid(a.grantee) end grantee, pg_get_userbyid(a.grantor) grantor,
      a.privilege_type privilege, a.is_grantable grantable
    from pg_database d cross join lateral aclexplode(coalesce(d.datacl, acldefault('d',d.datdba))) a
    where d.datname=$1 order by 1 nulls first,2,3,4`, [database])).rows
  const settings = (await admin.query<DbMetadata['settings'][number]>(`
    select case when setrole=0 then null else pg_get_userbyid(setrole) end role, unnest(setconfig) setting
    from pg_db_role_setting join pg_database d on setdatabase=d.oid where d.datname=$1 order by 1 nulls first,2`, [database])).rows
  return { owner: row.owner, databaseAcl: row.databaseAcl, connectionLimit: row.connectionLimit, grants, settings }
}
export async function cloneDatabase(admin: Pool, source: string, target: string, metadata: DbMetadata) {
  if (source === target || (await admin.query('select 1 from pg_database where datname=$1', [target])).rowCount) fail('database clone destination already exists')
  await assertNoSessions(admin, source)
  await admin.query('create database ' + ident(target) + ' with template ' + ident(source) + ' owner ' + ident(metadata.owner))
  // Database-level ACLs and ALTER DATABASE/ROLE settings do not follow
  // CREATE DATABASE TEMPLATE, unlike table/schema grants.
  if (metadata.databaseAcl !== null) {
    if (metadata.grants.some(grant => grant.grantor !== metadata.owner || !['CONNECT','CREATE','TEMPORARY'].includes(grant.privilege)))
      fail('database grants require explicit reconciliation')
    await admin.query('revoke all on database ' + ident(target) + ' from public, ' + ident(metadata.owner))
    for (const grant of metadata.grants)
      await admin.query('grant ' + grant.privilege + ' on database ' + ident(target) + ' to ' +
        (grant.grantee === null ? 'public' : ident(grant.grantee)) + (grant.grantable ? ' with grant option' : ''))
  }
  await admin.query('alter database ' + ident(target) + ' connection limit ' + metadata.connectionLimit)
  for (const { role, setting } of metadata.settings) {
    const split = setting.indexOf('=')
    const key = setting.slice(0, split)
    if (split < 1 || !/^[a-zA-Z_][a-zA-Z0-9_.]*$/.test(key)) fail('unreviewed database setting')
    const prefix = role === null ? 'alter database ' + ident(target) : 'alter role ' + ident(role) + ' in database ' + ident(target)
    await admin.query(prefix + ' set ' + ident(key) + ' to ' + literal(setting.slice(split + 1)))
  }
  const actual = await databaseMetadata(admin, target)
  const { owner, connectionLimit, grants, settings } = metadata
  if (manifestDigest({ ...actual, databaseAcl: null }) !== manifestDigest({ owner, connectionLimit, grants, settings, databaseAcl: null }))
    fail('database clone metadata differs')
}

type Digests = { app: string; checkpoints: string }
/** Hash every retained row plus stable schema/constraint/ACL metadata. Never
 * print row material (including credentials or authored text). New Kysely
 * migration timestamps are generated independently in stage and activation. */
export async function digestPostgres(options: PostgresMaintenanceOptions, database: string): Promise<Digests> {
  const pool = new Pool({ connectionString: databaseUrl(options.adminUrl, database), max: 1 })
  const client = await pool.connect()
  try {
    await client.query('begin isolation level repeatable read read only')
    await client.query("set local search_path = pg_catalog")
    const namespaces = (await client.query<{ name: string }>("select nspname name from pg_namespace where nspname not like 'pg_%' and nspname <> 'information_schema' order by nspname")).rows
    if (namespaces.map(row => row.name).join(',') !== 'public,studio_checkpoints') fail('unexpected application/checkpoint schema')
    async function schemaDigest(schema: string) {
      const hash = createHash('sha256')
      const add = (value: unknown) => hash.update(manifestDigest(value))
      const metadata = [
        `select nspname, pg_get_userbyid(nspowner) owner, nspacl::text acl from pg_namespace where nspname=$1`,
        `select c.relname, c.relkind, c.relpersistence, c.reloptions, pg_get_userbyid(c.relowner) owner, c.relacl::text acl, c.reltablespace::int tablespace
         from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname=$1 and c.relkind in ('r','p','v','m','S','f') order by c.relname`,
        `select c.relname, a.attnum, a.attname, format_type(a.atttypid,a.atttypmod) type, a.attnotnull, a.attidentity, a.attgenerated, a.attacl::text acl,
          pg_get_expr(d.adbin,d.adrelid) default_expr from pg_attribute a join pg_class c on c.oid=a.attrelid join pg_namespace n on n.oid=c.relnamespace
          left join pg_attrdef d on d.adrelid=c.oid and d.adnum=a.attnum
          where n.nspname=$1 and c.relkind in ('r','p','v','m','S','f') and a.attnum>0 and not a.attisdropped order by c.relname,a.attnum`,
        `select c.relname, con.conname, pg_get_constraintdef(con.oid) definition, con.convalidated, con.condeferrable, con.condeferred
          from pg_constraint con join pg_class c on c.oid=con.conrelid join pg_namespace n on n.oid=c.relnamespace where n.nspname=$1 order by c.relname,con.conname`,
        `select tablename,indexname,indexdef from pg_indexes where schemaname=$1 order by tablename,indexname`,
        `select c.relname,t.tgname,pg_get_triggerdef(t.oid) definition,t.tgenabled from pg_trigger t join pg_class c on c.oid=t.tgrelid
          join pg_namespace n on n.oid=c.relnamespace where n.nspname=$1 and not t.tgisinternal order by c.relname,t.tgname`,
      ]
      for (const query of metadata) add((await client.query(query, [schema])).rows)
      const relations = (await client.query<{ name: string; kind: string; tablespace: number }>(`
        select c.relname name,c.relkind kind,c.reltablespace::int tablespace from pg_class c join pg_namespace n on n.oid=c.relnamespace
        where n.nspname=$1 and c.relkind in ('r','p','v','m','S','f') order by c.relname`, [schema])).rows
      for (const relation of relations) {
        if (relation.tablespace !== 0 || !['r','S'].includes(relation.kind)) fail('unsupported relation or tablespace')
        add(relation.name)
        const name = qualified(schema, relation.name)
        if (relation.kind === 'S') {
          add((await client.query('select last_value::text,is_called from ' + name)).rows)
          continue
        }
        const row = schema === 'public' && relation.name === 'kysely_migration'
          ? "case when t.name in ('0004_git_connections','0005_repository_catalog') then to_jsonb(t)-'timestamp' else to_jsonb(t) end"
          : 'to_jsonb(t)'
        // Cursor batches bound memory on large retained stories/checkpoint DBs.
        await client.query('declare cutover_rows no scroll cursor for select (' + row + ')::text as row from ' + name + ' t order by (' + row + ')::text collate "C"')
        let count = 0
        for (;;) {
          const batch = await client.query<{ row: string }>('fetch forward 256 from cutover_rows')
          if (!batch.rows.length) break
          for (const { row } of batch.rows) { hash.update(createHash('sha256').update(row).digest()); count++ }
        }
        await client.query('close cutover_rows')
        add(count)
      }
      return hash.digest('hex')
    }
    const result = { app: await schemaDigest('public'), checkpoints: await schemaDigest('studio_checkpoints') }
    await client.query('commit')
    return result
  } catch (error) { await client.query('rollback'); throw error }
  finally { client.release(); await pool.end() }
}
export async function assertPostgresCapacity(options: PostgresMaintenanceOptions, admin: Pool, database: string) {
  canonicalDirectory(options.storagePath)
  const size = (await admin.query<{ bytes: string }>('select pg_database_size($1)::text bytes', [database])).rows[0]?.bytes
  if (!size) fail('database size unavailable')
  const free = statfsSync(options.storagePath, { bigint: true })
  if (free.bavail * free.bsize < BigInt(size) * 4n * 6n / 5n + 64n * 1024n * 1024n || free.ffree < 4096n)
    fail('insufficient PostgreSQL staging/backup/restore capacity')
}
