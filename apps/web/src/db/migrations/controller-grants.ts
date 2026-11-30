import { sql, type Kysely } from 'kysely'

/** The dedicated controller can inspect mount identity and the actual app
 * generation, but not credentials, content, Publications or checkpoints. */
export async function grantCutoverControllerCatalog(db: Kysely<any>, role = 'studio_controller') {
  const schema = (await sql<{ name: string }>`select current_schema() as name`.execute(db)).rows[0]?.name
  if (!schema) throw new Error('PostgreSQL application schema is not selected')
  const grantee = sql.id(role)
  await sql`grant usage on schema ${sql.id(schema)} to ${grantee}`.execute(db)
  await sql`revoke all privileges on all tables in schema ${sql.id(schema)} from ${grantee}`.execute(db)
  const grants = [
    ['threads', ['owner_id', 'id', 'story_id', 'worktree_path', 'archived_at']],
    ['stories', ['owner_id', 'id', 'repository_id', 'story_subdir', 'archived_at']],
    ['repositories', ['owner_id', 'id', 'source_kind', 'archived_at']],
    ['studio_storage_generation', ['singleton', 'generation_id', 'manifest_sha256', 'schema_version', 'created_at']],
  ] as const
  for (const [table, columns] of grants) {
    await sql`grant select (${sql.join(columns.map(column => sql.id(column)))}) on ${sql.id(schema, table)} to ${grantee}`.execute(db)
  }
}
