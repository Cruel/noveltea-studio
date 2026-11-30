import assert from 'node:assert/strict'
import { sql, type Kysely } from 'kysely'
import { openCutoverSchemaForVerification } from './migrations/cutover'
import { schemaConstraintProfile } from './schema-parity'
import { withDisposablePostgres } from './disposable-postgres'
import type { DatabaseOptions } from './kysely-connection'
import { studioBoolean, storedStudioBoolean, studioJson, storedStudioJson, studioSafeInteger, studioTimestamp } from './kysely-values'

const expected = ['accounts', 'git_connections', 'owner_settings', 'pi_credentials', 'publications', 'rate_limits', 'repositories', 'repository_bootstrap_intents', 'sessions', 'stories', 'studio_storage_generation', 'thread_messages', 'thread_steering', 'threads', 'users', 'verifications']
async function profile(db: Kysely<any>) {
  const tables = (await db.introspection.getTables()).filter(t => !t.name.startsWith('kysely_'))
  assert.deepEqual(tables.map(t => t.name).sort(), expected)
  return tables.map(t => ({ table: t.name, columns: t.columns.map(c => ({
    name: c.name, type: c.dataType.toLowerCase().replace(/^int4$/, 'integer').replace(/^int8$/, 'bigint'), nullable: c.isNullable,
    defaulted: c.hasDefaultValue, generated: c.isAutoIncrementing,
  })).sort((a, b) => a.name.localeCompare(b.name)) })).sort((a, b) => a.table.localeCompare(b.table))
}

async function verify(options: DatabaseOptions) {
  const connection = await openCutoverSchemaForVerification(options)
  try {
    const row = (await sql<{ flag: number; payload: string; timestamp: string; bigCount: number | string }>`
      SELECT 1 AS flag, '{"hello":true}' AS payload, '2026-11-09T00:00:00.000Z' AS timestamp, CAST(42 AS BIGINT) AS big_count
    `.execute(connection.db)).rows[0]!
    assert.equal(studioBoolean(row.flag), true)
    assert.equal(storedStudioBoolean(false), 0)
    assert.deepEqual(studioJson(row.payload), { hello: true })
    assert.equal(storedStudioJson({ hello: true }), row.payload)
    assert.equal(studioTimestamp(row.timestamp), '2026-11-09T00:00:00.000Z')
    assert.equal(studioSafeInteger(row.bigCount), 42)
    return { columns: await profile(connection.db), constraints: await schemaConstraintProfile(connection.db, options.backend) }
  } finally {
    await connection.shared.close()
  }
}

const sqlite = await verify({ backend: 'sqlite', path: ':memory:' })
const url = process.env.NT_TEST_PG_URL ?? process.env.DATABASE_URL
if (url) {
  const postgres = await withDisposablePostgres(url, verify)
  assert.deepEqual(postgres, sqlite)
  console.log('SQLite/PostgreSQL columns, defaults, keys, foreign keys, check inventory, indexes and value parity verified.')
} else {
  console.log('SQLite schema and runtime values verified; PostgreSQL parity skipped (configure DATABASE_URL or NT_TEST_PG_URL).')
}
