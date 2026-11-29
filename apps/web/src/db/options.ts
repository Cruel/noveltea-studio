import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DatabaseOptions } from './kysely-connection.ts'

let envLoaded = false

function findRepoRoot(start: string): string | null {
  let cursor = resolve(start)
  for (let i = 0; i < 6; i++) {
    if (existsSync(resolve(cursor, 'pnpm-workspace.yaml'))) return cursor
    const parent = resolve(cursor, '..')
    if (parent === cursor) break
    cursor = parent
  }
  return null
}

/** Load the single repo-root .env once without overwriting variables already set in process.env. */
export function loadStudioEnv(role?: 'agent-worker') {
  if (envLoaded) return
  envLoaded = true
  // Split processes receive explicit, disjoint environment allowlists.
  if (process.env.NT_INIT_MANAGED === '1' || role === 'agent-worker' || process.env.NT_AGENT_RPC_URL !== undefined || process.env.NT_AGENT_RPC_TOKEN !== undefined) return
  const repoRoot =
    findRepoRoot(process.cwd()) ??
    findRepoRoot(dirname(fileURLToPath(import.meta.url)))
  if (!repoRoot) return
  const envFile = resolve(repoRoot, '.env')
  if (existsSync(envFile)) process.loadEnvFile(envFile)
}

export function studioDataDir() {
  loadStudioEnv()
  return resolve(process.env.STUDIO_DATA_DIR || '.local/studio')
}

export function studioWorkspaceDir() {
  loadStudioEnv()
  const data = studioDataDir()
  const workspace = resolve(process.env.STUDIO_GIT_CACHE_DIR || data + '-git')
  if (workspace === data || workspace.startsWith(data + '/') || data.startsWith(workspace + '/'))
    throw new Error('STUDIO_GIT_CACHE_DIR must be separate from STUDIO_DATA_DIR')
  return workspace
}

export function databaseOptions(): DatabaseOptions {
  loadStudioEnv()
  return process.env.DATABASE_URL
    ? { backend: 'postgres', connection: { connectionString: process.env.DATABASE_URL } }
    : { backend: 'sqlite', path: resolve(studioDataDir(), 'studio.sqlite') }
}
