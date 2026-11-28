import { resolve } from 'node:path'
import type { DatabaseOptions } from './kysely-connection'

export function studioDataDir() {
  return resolve(process.env.STUDIO_DATA_DIR || '.local/studio')
}

export function databaseOptions(): DatabaseOptions {
  return process.env.DATABASE_URL
    ? { backend: 'postgres', connection: { connectionString: process.env.DATABASE_URL } }
    : { backend: 'sqlite', path: resolve(studioDataDir(), 'studio.sqlite') }
}
