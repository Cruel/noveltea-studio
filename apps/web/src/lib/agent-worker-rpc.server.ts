import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { NoResultError } from 'kysely'
import { z } from 'zod'
import type { EmbeddedTurnService } from './embedded-turn-service.server'
import { defaultGitProvider } from './git-hosting.server'
import type { StoryRepoManager } from './story-repo.server'
import type { PublicationService } from './publication.server'
import type { PiVault } from './pi-credentials.server'
import type { StudioStore } from '../db/studio-store'
import { piCredentialsResponse } from './pi-credentials-http.server'
import { threadEventResponse } from './turn-http.server'
import { authError, StudioClientError } from './session.server'
import { commitShaSchema } from './publication-git.server'
import { budgetSchema } from './settings'

export type WorkerServices = {
  store: StudioStore
  turns: EmbeddedTurnService
  repos: StoryRepoManager
  inspector: EmbeddedTurnService['inspector']
  publication: PublicationService
  vault: PiVault
}
const owner = z.string().min(1).max(256)
const thread = z.string().uuid()
const title = z.string().trim().min(1).max(200)
const text = z.string().trim().min(1).max(100_000)
const revision = commitShaSchema.optional()
const checkpoint = z.string().min(1).max(256)
const remoteAccess = (providerFor: typeof defaultGitProvider) => z.strictObject({
  ownerId: owner, connectionId: z.string().min(1).max(256),
  kind: z.enum(['github', 'gitlab']),
  repo: z.strictObject({ id: z.string().regex(/^\d+$/), fullName: z.string().min(1).max(1024), defaultBranch: z.string().max(1024) }),
  cloneURL: z.string().url(), token: z.string().min(1).max(16384),
}).refine(value => {
  const provider = providerFor(value.kind)
  try { return value.cloneURL === provider.cloneURL(value.repo) } catch { return false }
}, 'Invalid remote access URL')
const story = z.discriminatedUnion('sourceKind', [
  z.strictObject({ sourceKind: z.literal('managed'), title, initialize: z.boolean().optional(), repositoryId: z.string().uuid().optional(), storySubdir: z.string().max(1024).optional() }),
  z.strictObject({ sourceKind: z.enum(['github', 'gitlab']), title, initialize: z.boolean().optional(), bootstrap: z.strictObject({ consent: z.literal(true), branch: z.string().max(1024).optional(), abandonUncertain: z.boolean().optional() }).optional(), remoteRepoId: z.string().regex(/^\d+$/), repositoryId: z.string().uuid().optional(), connectionId: z.string().min(1).max(200).optional(), storySubdir: z.string().max(1024), importPin: z.strictObject({ commit: commitShaSchema, branch: z.string().min(1).max(1024) }).optional() }),
])
const envelope = z.strictObject({ ownerId: owner, args: z.array(z.unknown()).max(5) })
const key = (ownerId: string, threadId: string) => ({ ownerId, threadId })

// Explicit allowlist: no reflective invocation or arbitrary worktree paths.
function operations(s: WorkerServices, ownerId: string, providerFor = defaultGitProvider, signal?: AbortSignal) {
  const access = remoteAccess(providerFor)
  const op = <T extends z.ZodType, R>(schema: T, fn: (args: z.output<T>) => R) =>
    (args: unknown) => fn(schema.parse(args))
  return {
    dashboard: op(z.tuple([z.boolean()]), ([allowLocal]) => s.turns.dashboard(ownerId, allowLocal)),
    startTurn: op(z.tuple([thread, z.strictObject({ objective: text, mode: z.enum(['autonomous', 'collaborative']).optional(), budget: budgetSchema.optional() })]), ([id, input]) => s.turns.startTurn({ ...key(ownerId, id), ...input })),
    resumeTurn: op(z.tuple([thread, z.strictObject({ checkpointId: checkpoint.optional(), rewind: z.boolean().optional(), response: z.unknown().optional() })]), ([id, input]) => s.turns.resumeTurn({ ...key(ownerId, id), ...input } as Parameters<EmbeddedTurnService['resumeTurn']>[0])),
    queueSteering: op(z.tuple([thread, text]), ([id, message]) => s.turns.queueSteering({ ...key(ownerId, id), message })),
    requestPause: op(z.tuple([thread]), ([id]) => s.turns.requestPause(key(ownerId, id))),
    cancelTurn: op(z.tuple([thread]), ([id]) => s.turns.cancelTurn(key(ownerId, id))),
    inspectThread: op(z.tuple([thread, z.boolean()]), ([id, history]) => s.turns.inspectThread(key(ownerId, id), history)),
    inspectStagedDiff: op(z.tuple([thread, checkpoint]), ([id, cp]) => s.turns.inspectStagedDiff(key(ownerId, id), cp)),
    catalogLifecycle: op(z.tuple([z.enum(['repository', 'story', 'thread']), thread, z.enum(['archive', 'restore', 'delete'])]), ([kind, id, action]) => s.turns.catalogLifecycle(ownerId, kind, id, action)),
    archiveThread: op(z.tuple([thread]), ([id]) => s.turns.archiveThread(key(ownerId, id))),
    deleteThread: op(z.tuple([thread]), ([id]) => s.turns.deleteThread(key(ownerId, id))),
    forkThread: op(z.tuple([thread, title, checkpoint.nullable()]), ([id, name, cp]) => s.turns.forkThread({ ...key(ownerId, id), title: name, checkpointId: cp ?? undefined })),
    createStory: op(z.tuple([story, access.nullable()]), ([input, remote]) => s.repos.createStory(ownerId, input, remote ?? undefined, providerFor)),
    createThread: op(z.tuple([thread, title, access.nullable()]), ([id, name, remote]) => s.repos.createThread(ownerId, id, name, remote)),
    renameThread: op(z.tuple([thread, title]), ([id, name]) => s.repos.renameThread(ownerId, id, name)),
    catalog: op(z.tuple([thread, revision]), ([id, rev]) => s.inspector.catalog(key(ownerId, id), rev)),
    history: op(z.tuple([thread, commitShaSchema, z.int().nonnegative()]), ([id, sha, offset]) => s.inspector.history(key(ownerId, id), sha, offset)),
    file: op(z.tuple([thread, z.string().min(1).max(1024), revision.nullable()]), ([id, path, rev]) => s.inspector.file(key(ownerId, id), path, rev ?? undefined)),
    scenes: op(z.tuple([thread, z.array(z.string().min(1).max(1024)), revision.nullable()]), ([id, paths, rev]) => s.inspector.scenes(key(ownerId, id), paths, rev ?? undefined)),
    diff: op(z.tuple([thread, revision.nullable()]), ([id, rev]) => s.inspector.diff(key(ownerId, id), rev ?? undefined)),
    context: op(z.tuple([thread, z.string().min(1).max(256), revision.nullable()]), ([id, record, rev]) => s.inspector.context(key(ownerId, id), record, rev ?? undefined)),
    graph: op(z.tuple([thread, z.strictObject({ id: z.string().min(1).max(256), scope: z.enum(['focused', 'related']).optional(), revision })]), ([id, input]) => s.inspector.graph(key(ownerId, id), input, signal)),
    checkpoints: op(z.tuple([thread]), ([id]) => s.inspector.checkpoints(key(ownerId, id))),
    preview: op(z.tuple([thread, access.nullable()]), ([id, remote]) => s.publication.preview(key(ownerId, id), remote ?? undefined)),
    publish: op(z.tuple([thread, z.strictObject({ commitSha: commitShaSchema, confirmProtectedCanon: z.boolean() }), access.nullable()]), ([id, input, remote]) => s.publication.publish(key(ownerId, id), input, remote ?? undefined)),
    modelCatalog: op(z.tuple([]), () => s.vault.catalog(ownerId)),
  }
}
export type WorkerOperation = keyof ReturnType<typeof operations>
export type WorkerResult<K extends WorkerOperation> = Awaited<ReturnType<ReturnType<typeof operations>[K]>>

const requestLimit = 1024 * 1024
const digest = (value: string) => createHash('sha256').update(value).digest()

export function createAgentWorkerServer(services: WorkerServices, token: string, providerFor = defaultGitProvider, verify?: () => Promise<import('../db/migrations/cutover').StorageGeneration>) {
  if (!token) throw new Error('Worker RPC token required')
  const expected = digest('Bearer ' + token)
  return createServer(async (req, res) => {
    const abort = new AbortController()
    res.once('close', () => abort.abort())
    const send = async (response: Response) => {
      if (res.destroyed) return
      res.writeHead(response.status, Object.fromEntries(response.headers))
      res.flushHeaders()
      if (response.body) await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), res, { signal: abort.signal })
      else res.end()
    }
    try {
      if (!timingSafeEqual(digest(req.headers.authorization ?? ''), expected)) {
        await send(authError(401, 'Unauthorized worker request'))
        return
      }
      let generation
      try { generation = await verify?.() }
      catch { await send(authError(503, 'Worker storage generation is not ready.')); return }
      if (req.url === '/health' && req.method === 'GET') {
        await send(Response.json({ ready: true, ...(generation ? { generation } : {}) }))
        return
      }
      if (req.method !== 'POST' || !req.url?.startsWith('/rpc/')) {
        await send(authError(404, 'Unknown worker endpoint'))
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of req) {
        if ((size += chunk.length) > requestLimit) { req.destroy(); return }
        chunks.push(chunk)
      }
      let parsed: z.output<typeof envelope>
      try { parsed = envelope.parse(JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
      catch { await send(authError(400, 'Invalid worker request')); return }
      const { ownerId, args } = parsed
      // Even on the trusted channel, all resources are owner-scoped.
      await services.store.getSettings(ownerId)
      const name = req.url.slice('/rpc/'.length)
      if (name === 'events') {
        const [id] = z.tuple([thread]).parse(args)
        await send(await threadEventResponse(services.turns, key(ownerId, id), abort.signal))
      } else if (name === 'dashboardEvents') {
        const [allowLocal] = z.tuple([z.boolean()]).parse(args)
        await send(services.turns.dashboardEvents(ownerId, abort.signal, allowLocal))
      } else if (name === 'piCredentials') {
        const [method, body] = z.tuple([z.enum(['GET', 'POST']), z.string().max(16384).nullable()]).parse(args)
        await send(await piCredentialsResponse(services.vault, ownerId, new Request('http://worker/credentials', {
          method, ...(method === 'POST' ? { body: body ?? '' } : {}),
        })))
      } else {
        const allowed = operations(services, ownerId, providerFor, abort.signal)
        if (!Object.hasOwn(allowed, name)) { await send(authError(404, 'Unknown worker operation')); return }
        const result = await allowed[name as WorkerOperation](args)
        await send(Response.json({ value: result ?? null }, { headers: { 'Cache-Control': 'no-store' } }))
      }
    } catch (error) {
      if (abort.signal.aborted || res.headersSent) { res.destroy(); return }
      // Never serialize raw errors, which may contain paths or credentials.
      const response = error instanceof Response ? error
        : error instanceof StudioClientError ? authError(error.status, error.message)
        : error instanceof z.ZodError ? authError(400, 'Invalid worker arguments')
        : error instanceof NoResultError ? authError(404, 'Resource not found')
        : authError(409, 'Worker operation could not be completed.')
      await send(response).catch(() => res.destroy())
    }
  })
}
