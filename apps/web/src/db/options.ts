import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import type { DatabaseOptions } from './kysely-connection.ts'

let envLoaded = false
const COMPOSE_ONLY_ENV_KEYS = new Set([
  'NT_AGENT_RPC_URL',
  'NT_AGENT_RPC_TOKEN',
  'NT_AGENT_RPC_HOST',
  'NT_AGENT_RPC_PORT',
  'NT_INIT_MANAGED',
  'NT_COMPOSE_CONTROLLER_GRANT',
  'NT_REQUIRE_SANDBOX_TOOLS',
  'NT_DOCKER_SOCKET',
  'NOVELTEA_CLI_DIR',
  'STUDIO_BIND_ADDRESS',
  'STUDIO_PORT',
  'POSTGRES_PASSWORD',
  'STUDIO_POSTGRES_PASSWORD',
  'STUDIO_CONTROLLER_PASSWORD',
])

function isComposeOnlyEnvKey(key: string): boolean {
  return COMPOSE_ONLY_ENV_KEYS.has(key) || key.startsWith('NT_SANDBOX_')
}

/** Apply a repo-root .env file for embedded local development without
 * overwriting existing process.env values or importing split/Compose-only keys. */
export function applyStudioEnvFile(content: string, target: NodeJS.ProcessEnv = process.env) {
  for (const [key, value] of Object.entries(parseEnv(content))) {
    // An explicitly empty Git identity is invalid, rather than a request to use defaults.
    const identity = key === 'STUDIO_GIT_AUTHOR_NAME' || key === 'STUDIO_GIT_AUTHOR_EMAIL'
    if ((!value && !identity) || isComposeOnlyEnvKey(key) || target[key] !== undefined) continue
    target[key] = value
  }
}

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

/** Load the single repo-root .env once for embedded local dev without overwriting process.env. */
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
  if (existsSync(envFile)) applyStudioEnvFile(readFileSync(envFile, 'utf8'))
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
