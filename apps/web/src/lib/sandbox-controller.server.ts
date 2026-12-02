import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { spawn } from 'node:child_process'
import { createServer, type IncomingMessage } from 'node:http'
import { lstat, realpath, readdir } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { z } from 'zod'
import { FILE_TOOLS, READ_ONLY_FILE_TOOLS, SANDBOX_REQUEST_LIMIT, SANDBOX_RESPONSE_LIMIT, type SandboxIdentity, type FileTool } from '@noveltea/engine'
import type { QueryExecutor } from '../db/kysely-connection'
import type { StudioDb } from '../db/studio-db'

export class SandboxError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

const identityFields = { ownerId: z.string().regex(/^[a-zA-Z0-9_-]+$/).max(200), threadId: z.string().regex(/^[a-zA-Z0-9_-]+$/).max(200), mode: z.enum(['ro', 'rw']) }
const identitySchema = z.strictObject(identityFields)
const leaseFields = { ...identityFields, lease: z.uuid() }
const scope = z.enum(['story', 'attachedSources']).optional()
const path = z.string().max(4096)
const number = z.number().int().positive().optional()
const text = z.string().max(1024 * 1024)
const toolParams = {
  read: z.strictObject({ path, scope, offset: number, limit: number }),
  write: z.strictObject({ path, content: text }),
  edit: z.strictObject({ path, oldText: text.min(1), newText: text, replaceAll: z.boolean().optional() }),
  move: z.strictObject({ from: path, to: path, overwrite: z.boolean().optional() }),
  delete: z.strictObject({ path, recursive: z.boolean().optional() }),
  grep: z.strictObject({ path: path.optional(), scope, pattern: z.string().min(1).max(4096), caseInsensitive: z.boolean().optional(), maxMatches: number }),
  find: z.strictObject({ path: path.optional(), scope, pattern: path.optional(), maxResults: number }),
  ls: z.strictObject({ path: path.optional(), scope }),
} satisfies Record<FileTool, z.ZodType>

export interface SandboxMount { subpath: string; storyRoot: string; filesystemIdentity: string }

/** The catalog, not the RPC payload, is the only mount authority. */
export async function resolveSandboxMount(db: QueryExecutor<StudioDb>, cacheRoot: string, identity: SandboxIdentity): Promise<SandboxMount> {
  const row = await db.selectFrom('threads').innerJoin('stories', join => join
    .onRef('threads.storyId', '=', 'stories.id').onRef('threads.ownerId', '=', 'stories.ownerId'))
    .innerJoin('repositories', join => join.onRef('stories.repositoryId', '=', 'repositories.id').onRef('stories.ownerId', '=', 'repositories.ownerId'))
    .select(['threads.worktreePath', 'repositories.id as repositoryId', 'repositories.sourceKind', 'stories.storySubdir'])
    .where('threads.archivedAt', 'is', null).where('stories.archivedAt', 'is', null).where('repositories.archivedAt', 'is', null)
    .where('threads.ownerId', '=', identity.ownerId).where('threads.id', '=', identity.threadId).executeTakeFirst()
  if (!row) throw new SandboxError(404, 'Thread not found.')
  const prefix = row.sourceKind === 'managed' ? 'managed' : row.sourceKind === 'remote' ? 'remotes' : null
  const safe = (s: string) => /^[a-zA-Z0-9_-]+$/.test(s)
  const subdir = row.storySubdir.split('/')
  if (!prefix || !safe(identity.ownerId) || !safe(identity.threadId) || !safe(row.repositoryId) ||
      subdir.some(s => !s || s.startsWith('.') || /[\\,=\x00-\x1f]/.test(s)))
    throw new SandboxError(409, 'Invalid or empty Story subdirectory or unsupported cache namespace.')
  const worktree = join(cacheRoot, prefix, identity.ownerId, row.repositoryId, 'worktrees', identity.threadId)
  const storyRoot = join(worktree, ...subdir)
  if (row.worktreePath !== worktree) throw new SandboxError(409, 'Thread worktree path mismatch.')
  let filesystemIdentity: string
  try {
    const info = await lstat(storyRoot, { bigint: true })
    filesystemIdentity = info.dev + ':' + info.ino
    if (await realpath(cacheRoot) !== cacheRoot || await realpath(storyRoot) !== storyRoot || !(await lstat(storyRoot)).isDirectory())
      throw new Error('redirected path')
    // A linked worktree's .git belongs outside the projection. Reject nested
    // Git metadata, symlinks, hardlinks and special files rather than allowing
    // the trusted worker's native CLI to follow them outside the Story.
    let entries = 0
    async function inspect(dir: string) {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (++entries > 10_000 || entry.name.toLowerCase() === '.git' ||
            (!entry.isDirectory() && !entry.isFile())) throw new Error('unsupported entry')
        const child = join(dir, entry.name)
        if (entry.isDirectory()) await inspect(child)
        else if ((await lstat(child)).nlink !== 1) throw new Error('hardlink')
      }
    }
    await inspect(storyRoot)
  } catch { throw new SandboxError(409, 'Story projection is missing, redirected or unsafe.') }
  return { storyRoot, filesystemIdentity, subpath: storyRoot.slice(cacheRoot.length + 1).split(sep).join('/') }
}

export interface SandboxDocker {
  create(name: string, mount: SandboxMount, mode: SandboxIdentity['mode']): Promise<void>
  execute(name: string, tool: FileTool, params: unknown): Promise<unknown>
  remove(name: string): Promise<void>
  list(): Promise<string[]>
}

export async function dockerCommand(args: string[], input?: string): Promise<string> {
  return new Promise((yes, no) => {
    const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let size = 0
    const chunks: Buffer[] = []
    let failure: Error | undefined
    const fail = (message: string) => { failure ??= new Error(message); child.kill('SIGKILL') }
    const timer = setTimeout(() => fail('Docker command timed out.'), 30_000)
    child.stdout.on('data', (chunk: Buffer) => {
      if ((size += chunk.length) > SANDBOX_RESPONSE_LIMIT) fail('Docker output exceeds limit.')
      else chunks.push(chunk)
    })
    child.stderr.resume()
    child.stdin.on('error', () => {}) // Docker may close stdin on early failure.
    child.on('error', error => { clearTimeout(timer); no(error) })
    child.on('close', code => {
      clearTimeout(timer)
      if (failure || code !== 0) no(failure ?? new Error('Docker command failed.'))
      else yes(Buffer.concat(chunks).toString('utf8').trim())
    })
    child.stdin.end(input)
  })
}

const label = 'noveltea.studio.sandbox'
export async function createSandboxDocker(config: { cacheVolume: string; skillsVolume: string; image: string; namespace: string }): Promise<SandboxDocker> {
  for (const value of [config.cacheVolume, config.skillsVolume, config.namespace])
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value)) throw new Error('Invalid sandbox volume or namespace.')
  if (config.cacheVolume === config.skillsVolume) throw new Error('Sandbox cache and skills volumes must be distinct.')
  const security = JSON.parse(await dockerCommand(['info', '--format', '{{json .SecurityOptions}}'])) as string[]
  if (!security.some(flag => /(^|=)rootless$/.test(flag))) throw new Error('Sandbox controller requires rootless Docker.')
  if (await dockerCommand(['info', '--format', '{{.CgroupVersion}}/{{.CgroupDriver}}']) !== '2/systemd')
    throw new Error('Sandbox controller requires cgroup v2/systemd.')
  for (const volume of [config.cacheVolume, config.skillsVolume]) await dockerCommand(['volume', 'inspect', volume])
  const image = await dockerCommand(['image', 'inspect', '--format', '{{.Id}}', config.image])
  if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error('Sandbox image must resolve to a local image ID.')
  const filter = label + '=' + config.namespace
  const list = async () => (await dockerCommand(['ps', '-a', '--filter', 'label=' + filter, '--format', '{{.Names}}'])).split('\n').filter(Boolean)
  return {
    async create(name, mount, mode) {
      await dockerCommand(['run', '-d', '--name', name, '--label', filter,
        '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
        '--read-only', '--pids-limit', '128', '--memory', '512m', '--cpus', '1',
        '--mount', 'type=volume,src=' + config.cacheVolume + ',dst=/story,volume-subpath=' + mount.subpath + (mode === 'ro' ? ',readonly' : '') + ',volume-nocopy',
        '--mount', 'type=volume,src=' + config.skillsVolume + ',dst=/opt/noveltea-skills,readonly,volume-nocopy',
        image])
      // The daemon resolves volume-subpath in its own namespace. Verify the
      // opened directory's identity, not just the validated controller path.
      const mounted = await dockerCommand(['exec', name, 'node', '-e',
        'const s=require("node:fs").statSync("/story",{bigint:true}); process.stdout.write(s.dev+":"+s.ino)'])
      if (mounted !== mount.filesystemIdentity) throw new Error('Docker mounted a different Story directory.')
    },
    async execute(name, tool, params) {
      const output = await dockerCommand(['exec', '-i', name, 'node', '/opt/noveltea-tool/sandbox-file-tool.js'], JSON.stringify({ tool, params }))
      const result = JSON.parse(output)
      if (typeof result.error === 'string') throw new SandboxError(422, result.error)
      if (!Object.hasOwn(result, 'result')) throw new Error('Invalid sandbox result.')
      return result.result
    },
    async remove(name) {
      // Do not report quiescence until both stop and removal are verified.
      if (!(await list()).includes(name)) return
      try { await dockerCommand(['stop', '--time', '0', name]) }
      catch { if ((await list()).includes(name)) throw new Error('Sandbox stop failed.') }
      try { await dockerCommand(['rm', name]) }
      catch { if ((await list()).includes(name)) throw new Error('Sandbox removal failed.') }
    },
    list,
  }
}

interface Lease { id: string; name: string; identity: SandboxIdentity; mount: SandboxMount; active: number; idle: Promise<void>; settleIdle?: () => void; touched: number; poisoned: boolean; queue: Promise<void>; runningReads: number; readWaiters: Array<() => void> }

const DEFAULT_MAX_READ_CONCURRENCY = 4

export class SandboxController {
  private readonly leases = new Map<string, Lease>()
  private readonly locks = new Map<string, Promise<void>>()
  constructor(private readonly resolveMount: (identity: SandboxIdentity) => Promise<SandboxMount>,
    private readonly docker: SandboxDocker, private readonly ttlMs = 5 * 60_000, private readonly now = Date.now,
    private readonly namespace = 'studio', private readonly maxReadConcurrency = DEFAULT_MAX_READ_CONCURRENCY) {}
  private key(identity: SandboxIdentity) { return JSON.stringify([identity.ownerId, identity.threadId, identity.mode]) }
  private async locked<T>(key: string, task: () => Promise<T>): Promise<T> {
    const prior = this.locks.get(key) ?? Promise.resolve()
    let release!: () => void
    const next = new Promise<void>(yes => { release = yes })
    this.locks.set(key, next)
    await prior
    try { return await task() }
    finally { release(); if (this.locks.get(key) === next) this.locks.delete(key) }
  }
  async acquire(identity: SandboxIdentity) {
    const key = this.key(identity)
    return this.locked(key, async () => {
      const mount = await this.resolveMount(identity)
      let existing = this.leases.get(key)
      if (existing) {
        if (identity.mode === 'rw') throw new SandboxError(409, 'Writer sandbox is already acquired.')
        if (existing.poisoned || existing.mount.storyRoot !== mount.storyRoot ||
            existing.mount.filesystemIdentity !== mount.filesystemIdentity) {
          if (existing.active) throw new SandboxError(409, 'Previous sandbox is still active.')
          await this.docker.remove(existing.name)
          this.leases.delete(key)
          existing = undefined
        } else {
          existing.touched = this.now()
          return existing.id
        }
      }
      const id = randomUUID()
      const name = 'nt-sandbox-' + createHash('sha256').update(this.namespace + key + id).digest('hex').slice(0, 32)
      const lease: Lease = { id, name, mount, identity, active: 0, idle: Promise.resolve(), touched: this.now(), poisoned: false, queue: Promise.resolve(), runningReads: 0, readWaiters: [] }
      // Track before create: a lost Docker response must not orphan a writer.
      this.leases.set(key, lease)
      try {
        await this.docker.create(name, mount, identity.mode)
        const confirmed = await this.resolveMount(identity)
        if (confirmed.storyRoot !== mount.storyRoot || confirmed.filesystemIdentity !== mount.filesystemIdentity)
          throw new Error('Story directory changed during sandbox acquisition.')
      }
      catch (error) { lease.poisoned = true; await this.docker.remove(name); this.leases.delete(key); throw error }
      return id
    })
  }
  async execute(identity: SandboxIdentity, id: string, tool: FileTool, params: unknown) {
    const parsed = toolParams[tool].parse(params)
    if (identity.mode === 'ro' && !READ_ONLY_FILE_TOOLS.includes(tool)) throw new SandboxError(403, 'Read-only sandbox.')
    if ('scope' in parsed && parsed.scope === 'attachedSources') throw new SandboxError(400, 'Attached sources are not mounted.')
    const key = this.key(identity)
    const lease = await this.locked(key, async () => {
      const current = this.leases.get(key)
      if (!current || current.id !== id || current.poisoned) throw new SandboxError(409, 'Sandbox lease is not active.')
      const mount = await this.resolveMount(identity)
      if (mount.storyRoot !== current.mount.storyRoot || mount.filesystemIdentity !== current.mount.filesystemIdentity) throw new SandboxError(409, 'Sandbox mount identity changed.')
      if (current.active++ === 0) current.idle = new Promise<void>(yes => { current.settleIdle = yes })
      return current
    })
    const run = async () => {
      if (lease.poisoned) throw new SandboxError(409, 'Sandbox lease is not active.')
      try { return await this.docker.execute(lease.name, tool, parsed) }
      catch (error) {
        // A Docker transport failure on a writer can leave a mutating exec
        // running. Poison writer leases until verified stop/removal; keep
        // shared read-only leases available so concurrent readers do not cascade.
        if (identity.mode === 'rw' && !(error instanceof SandboxError)) lease.poisoned = true
        throw error
      }
    }
    try {
      if (identity.mode === 'ro') {
        while (lease.runningReads >= this.maxReadConcurrency) {
          if (lease.poisoned) throw new SandboxError(409, 'Sandbox lease is not active.')
          await new Promise<void>(resolve => { lease.readWaiters.push(resolve) })
        }
        if (lease.poisoned) throw new SandboxError(409, 'Sandbox lease is not active.')
        lease.runningReads++
        try { return await run() }
        finally {
          lease.runningReads--
          lease.readWaiters.shift()?.()
        }
      }
      const result = lease.queue.then(run)
      lease.queue = result.then(() => {}, () => {})
      return await result
    } finally {
      if (--lease.active === 0) { lease.settleIdle?.(); lease.settleIdle = undefined }
      lease.touched = this.now()
    }
  }
  async renew(identity: SandboxIdentity, id: string) {
    const key = this.key(identity)
    await this.locked(key, async () => {
      const lease = this.leases.get(key)
      if (identity.mode !== 'rw' || !lease || lease.id !== id || lease.poisoned)
        throw new SandboxError(409, 'Writer sandbox lease is not active.')
      lease.touched = this.now()
    })
  }
  private async stopLease(key: string, lease: Lease) {
    lease.poisoned = true
    while (lease.readWaiters.length) lease.readWaiters.shift()?.()
    await this.docker.remove(lease.name)
    // stop/rm kills running exec processes; also settle their RPC handlers
    // before returning the successful quiescence receipt to the worker.
    await lease.idle
    this.leases.delete(key)
  }
  async dispose(identity: SandboxIdentity, id: string) {
    const key = this.key(identity)
    await this.locked(key, async () => {
      const lease = this.leases.get(key)
      if (!lease || lease.id !== id) throw new SandboxError(409, 'Sandbox lease is not active.')
      await this.stopLease(key, lease)
    })
  }
  /** The single trusted worker holds its Thread lifecycle lock across this
   * request and the catalog mutation, so no new Turn can acquire a lease. */
  async releaseThread(identity: Pick<SandboxIdentity, 'ownerId' | 'threadId'>) {
    for (const mode of ['rw', 'ro'] as const) {
      const key = this.key({ ...identity, mode })
      await this.locked(key, async () => {
        const lease = this.leases.get(key)
        if (lease) await this.stopLease(key, lease)
      })
    }
  }
  async reap() {
    await Promise.allSettled([...this.leases.entries()].map(([key, lease]) => this.locked(key, async () => {
      if (this.leases.get(key) !== lease || lease.active || this.now() - lease.touched < this.ttlMs) return
      lease.poisoned = true
      await this.docker.remove(lease.name)
      this.leases.delete(key)
    })))
    // Also catch containers whose create response was lost before the daemon
    // completed the operation. New acquisitions register before Docker runs.
    const names = await this.docker.list()
    for (const name of names) {
      if (![...this.leases.values()].some(lease => lease.name === name)) await this.docker.remove(name)
    }
  }
  /** Single controller per namespace; on restart old leases cannot be reused. */
  async reapOrphans() { for (const name of await this.docker.list()) await this.docker.remove(name) }
}

async function readBody(req: IncomingMessage) {
  let count = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    const buf = Buffer.from(chunk)
    if ((count += buf.length) > SANDBOX_REQUEST_LIMIT) throw new SandboxError(413, 'Request exceeds limit.')
    chunks.push(buf)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw new SandboxError(400, 'Invalid JSON.') }
}
export function createControllerServer(controller: SandboxController, token: string, ready: () => boolean | Promise<import('../db/migrations/cutover').StorageGeneration> = () => true) {
  if (token.length < 48) throw new Error('Sandbox token must contain at least 48 characters.')
  const expected = Buffer.from('Bearer ' + token)
  return createServer(async (req, res) => {
    const send = (status: number, value: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(value))
    }
    const supplied = Buffer.from(req.headers.authorization ?? '')
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return send(401, { error: 'Unauthorized.' })
    let generation
    try { generation = await ready(); if (!generation) throw new Error('Not ready') }
    catch { return send(503, { error: 'Sandbox controller is not ready.' }) }
    try {
      if (req.method === 'GET' && req.url === '/health') return send(200, { status: 'ok', ...(generation === true ? {} : { generation }) })
      if (req.method !== 'POST') return send(405, { error: 'Method not allowed.' })
      const body = await readBody(req)
      if (req.url === '/acquire') return send(200, { lease: await controller.acquire(identitySchema.parse(body)) })
      if (req.url === '/execute') {
        const { lease, tool, params, ...identity } = z.strictObject({ ...leaseFields, tool: z.enum(FILE_TOOLS), params: z.unknown() }).parse(body)
        return send(200, await controller.execute(identity, lease, tool, params))
      }
      if (req.url === '/renew') {
        const { lease, ...identity } = z.strictObject(leaseFields).parse(body)
        await controller.renew(identity, lease)
        return send(200, { renewed: true })
      }
      if (req.url === '/release-thread') {
        await controller.releaseThread(identitySchema.omit({ mode: true }).parse(body))
        return send(200, { released: true })
      }
      if (req.url === '/dispose') {
        const { lease, ...identity } = z.strictObject(leaseFields).parse(body)
        await controller.dispose(identity, lease)
        return send(200, { disposed: true })
      }
      return send(404, { error: 'Not found.' })
    } catch (error) {
      return send(error instanceof SandboxError ? error.status : error instanceof z.ZodError ? 400 : 503,
        { error: error instanceof SandboxError ? error.message : error instanceof z.ZodError ? 'Invalid sandbox request.' : 'Sandbox operation failed.' })
    }
  })
}
