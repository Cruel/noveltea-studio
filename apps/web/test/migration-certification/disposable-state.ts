import { randomUUID } from 'node:crypto'
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Pool } from 'pg'
import type { DatabaseOptions } from '../../src/db/kysely-connection'

export type Backend = 'sqlite' | 'postgres'
export interface DisposableState {
  root: string
  data: string
  git: string
  options: DatabaseOptions
  migrate(coordinated: boolean): Promise<void>
  backup(): Promise<{ directory: string; database?: string }>
  restore(backup: { directory: string; database?: string }): Promise<void>
  discard(backup: { directory: string; database?: string }): Promise<void>
}

const name = () => 'studio_cert_' + randomUUID().replaceAll('-', '')
// Database names are generated locally, never accepted from the operator.
const quote = (id: string) => '"' + id + '"'

export async function withDisposableState<T>(
  backend: Backend, url: string | undefined, run: (state: DisposableState) => Promise<T>,
): Promise<T> {
  if (backend === 'postgres' && !url) throw new Error('A disposable PostgreSQL URL is required')
  const root = await mkdtemp(join(tmpdir(), 'studio-migration-cert-'))
  const data = join(root, 'data')
  const git = join(root, 'git')
  const database = name()
  const admin = backend === 'postgres' ? new Pool({ connectionString: url, connectionTimeoutMillis: 5000 }) : undefined
  const owned = new Set<string>()
  const create = async (id: string, template?: string) => {
    await admin!.query('CREATE DATABASE ' + quote(id) + (template ? ' TEMPLATE ' + quote(template) : ''))
    owned.add(id)
  }
  const drop = async (id: string) => {
    await admin!.query('DROP DATABASE ' + quote(id))
    owned.delete(id)
  }
  try {
    await mkdir(data); await mkdir(git)
    let databaseUrl: string | undefined
    if (admin) {
      await create(database)
      const target = new URL(url!)
      target.pathname = '/' + database
      target.searchParams.delete('options')
      databaseUrl = target.toString()
    }
    const options: DatabaseOptions = databaseUrl
      ? { backend: 'postgres', connection: { connectionString: databaseUrl } }
      : { backend: 'sqlite', path: join(data, 'studio.sqlite') }
    return await run({
      root, data, git, options,
      async migrate(coordinated) {
        // Exact local migration CLI or the schema entry point used by Compose init.
        // Never execute the unrelated Compose token/skill installation against the host.
        const env = { ...process.env, NT_INIT_MANAGED: '1', NT_COMPOSE_CONTROLLER_GRANT: '0',
          DATABASE_URL: databaseUrl ?? '', STUDIO_DATA_DIR: data }
        const args = coordinated
          ? ['--import', 'tsx', '--input-type=module', '-e', "import { initializeSchema } from './src/db/maintenance/legacy-fixture-init.ts'; await initializeSchema('migrate'); await initializeSchema('verify')"]
          : ['--import', 'tsx', '--input-type=module', '-e', "import { openMigratedDatabase } from './src/db/migrations.ts'; import { databaseOptions } from './src/db/options.ts'; const connection = await openMigratedDatabase(databaseOptions()); await connection.shared.close()"]
        execFileSync(process.execPath, args, { cwd: fileURLToPath(new URL('../../', import.meta.url)), env, stdio: 'pipe' })
      },
      async backup() {
        const directory = await mkdtemp(join(root, 'backup-'))
        const copy = admin ? name() : undefined
        try {
          await cp(data, join(directory, 'data'), { recursive: true, verbatimSymlinks: true })
          await cp(git, join(directory, 'git'), { recursive: true, verbatimSymlinks: true })
          // Isolated test server only: physical database clone includes all schemas,
          // checkpoint blobs, writes and migration metadata. Requires closed handles.
          if (copy) await create(copy, database)
          return { directory, database: copy }
        } catch (error) {
          if (copy && owned.has(copy)) await drop(copy)
          await rm(directory, { recursive: true, force: true })
          throw error
        }
      },
      async restore(backup) {
        if (backup.database) { await drop(database); await create(database, backup.database) }
        for (const [source, dest] of [['data', data], ['git', git]] as const) {
          await rm(dest, { recursive: true, force: true })
          await cp(join(backup.directory, source), dest, { recursive: true, verbatimSymlinks: true })
        }
      },
      async discard(backup) {
        if (backup.database) await drop(backup.database)
        await rm(backup.directory, { recursive: true, force: true })
      },
    })
  } finally {
    try { for (const id of owned) await drop(id) }
    finally { await admin?.end(); await rm(root, { recursive: true, force: true }) }
  }
}
