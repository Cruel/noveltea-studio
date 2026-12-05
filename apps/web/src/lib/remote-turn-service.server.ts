import { NoResultError } from 'kysely'
import type { ThreadKey } from '@noveltea/engine'
import type { WorkerOperation, WorkerResult } from './agent-worker-rpc.server'
import type { TurnService, StartRequest, ResumeRequest, ForkRequest, ServiceEvent } from './turn-service'
import type { StudioStore } from '../db/studio-store'
import { resolveRemoteAccess, type GitHosting } from './git-hosting.server'
import type { CreateStory } from './story-repo.server'
import { sceneRequestLimit, type StoryGraphRequest } from './story-inspector'
import type { PublishRequest } from './publication'
import { authError, StudioClientError } from './session.server'

export class AgentRpcClient {
  constructor(private readonly config: { url: string; token: string }) {}
  async generation(): Promise<import('../db/migrations/cutover').StorageGeneration> {
    const response = await fetch(this.config.url + '/health', { headers: { Authorization: 'Bearer ' + this.config.token },
      redirect: 'error', signal: AbortSignal.timeout(5000) })
    if (!response.ok) throw authError(503, 'Agent worker not ready.')
    return (await response.json()).generation
  }
  async response(name: WorkerOperation | 'events' | 'dashboardEvents' | 'piCredentials', ownerId: string, args: unknown[], signal?: AbortSignal) {
    try {
      const response = await fetch(this.config.url + '/rpc/' + name, {
        method: 'POST', redirect: 'error', signal: signal ?? AbortSignal.timeout(180_000),
        headers: { Authorization: 'Bearer ' + this.config.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ownerId, args }),
      })
      if (response.status === 401) {
        await response.body?.cancel().catch(() => {})
        return authError(503, 'Agent worker authentication failed.')
      }
      return response
    } catch (error) {
      if (signal?.aborted) throw error
      throw authError(503, 'Agent worker unavailable.')
    }
  }
  async callWithSignal<K extends WorkerOperation>(name: K, ownerId: string, signal: AbortSignal | undefined, ...args: unknown[]): Promise<WorkerResult<K>> {
    const response = await this.response(name, ownerId, args, signal)
    if (!response.ok) throw response
    const result = await response.json() as { value: WorkerResult<K> }
    return result.value
  }
  async call<K extends WorkerOperation>(name: K, ownerId: string, ...args: unknown[]): Promise<WorkerResult<K>> {
    return this.callWithSignal(name, ownerId, undefined, ...args)
  }
}

export class RemoteTurnService implements TurnService {
  constructor(private readonly rpc: AgentRpcClient) {}
  startTurn({ ownerId, threadId, ...input }: StartRequest) { return this.rpc.call('startTurn', ownerId, threadId, input) }
  resumeTurn({ ownerId, threadId, ...input }: ResumeRequest) { return this.rpc.call('resumeTurn', ownerId, threadId, input) }
  queueSteering({ ownerId, threadId, message }: ThreadKey & { message: string }) { return this.rpc.call('queueSteering', ownerId, threadId, message) }
  requestPause(key: ThreadKey) { return this.rpc.call('requestPause', key.ownerId, key.threadId) }
  cancelTurn(key: ThreadKey) { return this.rpc.call('cancelTurn', key.ownerId, key.threadId) }
  inspectThread(key: ThreadKey, history = false) { return this.rpc.call('inspectThread', key.ownerId, key.threadId, history) }
  inspectStagedDiff(key: ThreadKey, checkpointId: string) { return this.rpc.call('inspectStagedDiff', key.ownerId, key.threadId, checkpointId) }
  catalogLifecycle(ownerId: string, kind: import('../db/studio-store').CatalogResource, id: string, action: 'archive' | 'restore' | 'delete') { return this.rpc.call('catalogLifecycle', ownerId, kind, id, action) }
  archiveThread(key: ThreadKey) { return this.rpc.call('archiveThread', key.ownerId, key.threadId) }
  deleteThread(key: ThreadKey) { return this.rpc.call('deleteThread', key.ownerId, key.threadId) }
  forkThread(input: ForkRequest) { return this.rpc.call('forkThread', input.ownerId, input.threadId, input.title, input.checkpointId ?? null) }

  dashboard(ownerId: string, allowLocal: boolean) { return this.rpc.call('dashboard', ownerId, allowLocal) }
  dashboardEvents(ownerId: string, signal: AbortSignal, allowLocal = false) { return this.proxyEvents('dashboardEvents', ownerId, [allowLocal], signal) }

  /** The browser route proxies the worker's exact snapshot/progress boundary.
   * No second inspection or polling loop is introduced on web. */
  eventResponse(key: ThreadKey, signal: AbortSignal) {
    return this.proxyEvents('events', key.ownerId, [key.threadId], signal)
  }
  private async proxyEvents(name: 'events' | 'dashboardEvents', ownerId: string, args: unknown[], signal: AbortSignal) {
    const controller = new AbortController()
    const abort = () => controller.abort()
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    let upstream: Response
    try { upstream = await this.rpc.response(name, ownerId, args, controller.signal) }
    catch (error) { signal.removeEventListener('abort', abort); throw error }
    if (!upstream.ok || !upstream.body) { signal.removeEventListener('abort', abort); return upstream }
    const reader = upstream.body.getReader()
    const cleanup = () => { signal.removeEventListener('abort', abort); abort() }
    return new Response(new ReadableStream<Uint8Array>({
      async pull(stream) {
        try {
          const { value, done } = await reader.read()
          if (done) { cleanup(); stream.close() }
          else stream.enqueue(value)
        } catch (error) { cleanup(); stream.error(error) }
      },
      async cancel() { cleanup(); await reader.cancel().catch(() => {}) },
    }), { headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    } })
  }
  async subscribeEvents(key: ThreadKey, listener: (event: ServiceEvent) => void) {
    const controller = new AbortController()
    const response = await this.eventResponse(key, controller.signal)
    if (!response.ok || !response.body) throw response
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
    void (async () => {
      let pending = ''
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          pending += value
          for (let end = pending.indexOf('\n\n'); end !== -1; end = pending.indexOf('\n\n')) {
            const frame = pending.slice(0, end)
            pending = pending.slice(end + 2)
            if (frame.startsWith('event: progress\ndata: ')) listener(JSON.parse(frame.slice('event: progress\ndata: '.length)) as ServiceEvent)
          }
        }
      } catch { /* A disconnected transport is not a Turn failure. */ }
      finally { controller.abort(); await reader.cancel().catch(() => {}) }
    })()
    return () => controller.abort()
  }
}

/** DB/hosting on web; only resolved, owner-bound credentials cross RPC. */
export function remoteWorkerClients(rpc: AgentRpcClient, store: StudioStore, hosting: GitHosting) {
  const storyAccess = async (ownerId: string, storyId: string) => {
    const story = await store.getStory(ownerId, storyId)
    return story.sourceKind === 'github' || story.sourceKind === 'gitlab'
      ? resolveRemoteAccess(hosting, store, ownerId, story.sourceKind, story.remoteRepoId!, story.connectionId) : null
  }
  const threadAccess = async (key: ThreadKey, status: 404 | 409) => {
    try {
      return await storyAccess(key.ownerId, (await store.getThread(key.ownerId, key.threadId)).storyId)
    } catch (error) {
      if (error instanceof NoResultError) throw authError(status, 'Thread not available for Publication.')
      throw error
    }
  }
  return {
    turns: new RemoteTurnService(rpc),
    repos: {
      async createStory(ownerId: string, input: CreateStory) {
        let remote = null
        if (input.sourceKind === 'github' || input.sourceKind === 'gitlab') {
          const existing = await store.findRepository(ownerId, input)
          if (existing && input.connectionId !== undefined && input.connectionId !== existing.connectionId)
            throw authError(409, 'Repository uses a different Git identity. Rebind it explicitly in Settings.')
          remote = await resolveRemoteAccess(hosting, store, ownerId, input.sourceKind, input.remoteRepoId,
            existing ? existing.connectionId : input.connectionId, input.importPin)
        }
        return rpc.call('createStory', ownerId, input, remote)
      },
      async createThread(ownerId: string, storyId: string, title: string) {
        const remote = await storyAccess(ownerId, storyId).catch(async error => {
          const story = await store.getStory(ownerId, storyId)
          if (!story.initializationSha || !(error instanceof Response || error instanceof StudioClientError) || ![401, 403, 404, 409, 429, 502, 503].includes(error.status)) throw error
          return null
        })
        return rpc.call('createThread', ownerId, storyId, title, remote)
      },
      renameThread: (ownerId: string, id: string, title: string) => rpc.call('renameThread', ownerId, id, title),
    },
    inspector: {
      catalog: (key: ThreadKey, revision?: string) => revision ? rpc.call('catalog', key.ownerId, key.threadId, revision) : rpc.call('catalog', key.ownerId, key.threadId),
      history: (key: ThreadKey, sha: string, offset: number) => rpc.call('history', key.ownerId, key.threadId, sha, offset),
      file: (key: ThreadKey, path: string, revision?: string) => rpc.call('file', key.ownerId, key.threadId, path, revision ?? null),
      async scenes(key: ThreadKey, paths: string[], revision?: string) {
        const limit = sceneRequestLimit(paths)
        if (limit) throw authError(413, limit)
        return rpc.call('scenes', key.ownerId, key.threadId, paths, revision ?? null)
      },
      diff: (key: ThreadKey, revision?: string) => rpc.call('diff', key.ownerId, key.threadId, revision ?? null),
      context: (key: ThreadKey, record: string, revision?: string) => rpc.call('context', key.ownerId, key.threadId, record, revision ?? null),
      graph: (key: ThreadKey, input: StoryGraphRequest, signal?: AbortSignal) => rpc.callWithSignal(
        'graph', key.ownerId, signal, key.threadId,
        { id: input.id, ...(input.scope ? { scope: input.scope } : {}), ...(input.revision ? { revision: input.revision } : {}) },
      ),
      checkpoints: (key: ThreadKey) => rpc.call('checkpoints', key.ownerId, key.threadId),
    },
    publication: {
      preview: async (key: ThreadKey) => rpc.call('preview', key.ownerId, key.threadId, await threadAccess(key, 404)),
      publish: async (key: ThreadKey, input: PublishRequest) => rpc.call('publish', key.ownerId, key.threadId, input, await threadAccess(key, 409)),
    },
    catalog: (ownerId: string) => rpc.call('modelCatalog', ownerId),
    piCredentials: async (ownerId: string, request: Request) => {
      // Bound the public payload before forwarding; worker also validates it.
      let body: string | null = null
      if (request.method === 'POST') {
        const reader = request.body?.getReader()
        if (!reader) return authError(400, 'Invalid credential request')
        const chunks: Uint8Array[] = []
        let size = 0
        try {
          for (;;) {
            const { value, done } = await reader.read()
            if (done) break
            if ((size += value.byteLength) > 16384) return authError(400, 'Invalid credential request')
            chunks.push(value)
          }
          body = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
        } catch { return authError(400, 'Invalid credential request') }
        finally { await reader.cancel().catch(() => {}) }
      }
      return rpc.response('piCredentials', ownerId, [request.method, body], request.signal)
    },
  }
}
