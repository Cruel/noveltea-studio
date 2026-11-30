import { sql } from 'kysely'

export type MigrationBackend = 'sqlite' | 'postgres'
export function identityText(backend: MigrationBackend) {
  return backend === 'postgres' ? sql`text collate "C"` : sql`text collate binary`
}
