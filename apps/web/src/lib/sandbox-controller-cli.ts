import Database from 'better-sqlite3'
import { CamelCasePlugin, Kysely, PostgresDialect, SqliteDialect } from 'kysely'
import { Pool } from 'pg'
import { chmod, lstat, mkdir, readFile, realpath, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, sep } from 'node:path'
import { databaseOptions, studioDataDir, studioWorkspaceDir } from '../db/options'
import { assertLegacyRuntimeNotInMaintenance } from '../db/legacy-runtime-guard'
import type { StudioDb } from '../db/migrations/legacy-studio-db'
import { createControllerServer, createSandboxDocker, resolveSandboxMount, SandboxController } from './sandbox-controller.server'

async function main() {
  await assertLegacyRuntimeNotInMaintenance()
  const options = databaseOptions()
  const socket = process.env.NT_SANDBOX_SOCKET ?? ''
  const tokenFile = process.env.NT_SANDBOX_TOKEN_FILE ?? ''
  if (!isAbsolute(socket) || !isAbsolute(tokenFile)) throw new Error('Absolute sandbox socket and token file required.')
  const info = await lstat(tokenFile)
  if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error('Sandbox token file must be private and regular.')
  const token = (await readFile(tokenFile, 'utf8')).trim()
  if (token.length < 48) throw new Error('Sandbox token is too short.')
  const namespace = process.env.NT_SANDBOX_NAMESPACE ?? 'studio'
  const docker = await createSandboxDocker({
    cacheVolume: process.env.NT_SANDBOX_CACHE_VOLUME ?? 'noveltea-cache',
    skillsVolume: process.env.NT_SANDBOX_SKILLS_VOLUME ?? 'noveltea-skills',
    image: process.env.NT_SANDBOX_IMAGE ?? 'noveltea-studio-sandbox:local',
    namespace,
  })
  const cache = studioWorkspaceDir()
  const data = await realpath(studioDataDir())
  if (await realpath(cache) !== cache || data === cache || data.startsWith(cache + sep) || cache.startsWith(data + sep))
    throw new Error('Sandbox cache must be separate from Studio data.')
  const db = new Kysely<StudioDb>({
    plugins: [new CamelCasePlugin()],
    dialect: options.backend === 'sqlite'
      ? new SqliteDialect({ database: new Database(options.path, { readonly: true, fileMustExist: true, timeout: 1000 }) })
      : new PostgresDialect({ pool: new Pool({ ...options.connection, max: 2, connectionTimeoutMillis: 5000 }) }),
  })
  const controller = new SandboxController(key => resolveSandboxMount(db, cache, key), docker, undefined, undefined, namespace)
  let ready = false
  const server = createControllerServer(controller, token, () => ready)
  // The shared private socket is the single-controller ownership boundary.
  // Refuse existing sockets rather than unlinking an active controller.
  await mkdir(dirname(socket), { recursive: true, mode: 0o700 })
  if ((await lstat(dirname(socket))).mode & 0o022) throw new Error('Sandbox socket directory must not be group/world writable.')
  try {
    await new Promise<void>((yes, no) => {
      server.once('error', no)
      server.listen(socket, () => { server.off('error', no); yes() })
    })
    await chmod(socket, 0o600)
    // Do not serve requests while stale containers are being reconciled.
    // A new socket is inaccessible to other users and the worker uses health
    // for startup; hold request dispatch until reconciliation has completed.
  } catch (error) { await db.destroy(); throw error }
  try {
    await db.selectFrom('threads').innerJoin('stories', 'threads.storyId', 'stories.id').select(['threads.worktreePath', 'stories.storySubdir', 'stories.sourceKind']).limit(0).execute()
    await controller.reapOrphans()
    ready = true
  } catch (error) {
    server.close()
    await unlink(socket)
    await db.destroy()
    throw error
  }
  let sweep: Promise<void> | undefined
  const timer = setInterval(() => {
    sweep ??= controller.reap().catch(() => { console.error('Sandbox reaping failed; will retry.') }).finally(() => { sweep = undefined })
  }, 30_000)
  const shutdown = async () => {
    clearInterval(timer)
    await sweep
    await new Promise<void>(yes => server.close(() => yes()))
    try { await controller.reapOrphans() }
    finally { await db.destroy(); await unlink(socket).catch(() => {}) }
  }
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.once(signal, () => { void shutdown().catch(() => { process.exitCode = 1 }) })
}
main().catch(error => { console.error(error instanceof Error ? error.message : 'Sandbox controller failed.'); process.exitCode = 1 })
