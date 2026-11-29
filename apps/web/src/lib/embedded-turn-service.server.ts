import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { StoryEngine, parseResumeResponse, type StoryEngineOptions, type ThreadInspection, type ThreadKey } from '@noveltea/engine'
import type { StudioStore } from '../db/studio-store'
import type { KyselySteeringStore } from '../db/steering-store'
import type { StoryRepoManager } from './story-repo.server'
import type { SettingsService } from './settings.server'
import { StoryInspectorService } from './story-inspector.server'
import { budgetSchema } from './settings'
import { isBudgetIncrease } from './budget-increase'
import { summarizeAuthorResponse } from './author-response-summary'
import { StudioClientError } from './session.server'
import type { ForkRequest, ResumeRequest, ServiceEvent, StartRequest, TurnService } from './turn-service'

const keyOf = (key: ThreadKey) => JSON.stringify([key.ownerId, key.threadId])
const messageId = (key: ThreadKey, checkpointId: string, status: string) =>
  createHash('sha256').update(JSON.stringify([keyOf(key), checkpointId, status])).digest('hex')

export class EmbeddedTurnService implements TurnService {
  readonly inspector: StoryInspectorService
  private readonly engine: StoryEngine<KyselySteeringStore>
  private readonly running = new Set<string>()
  private readonly lifecycle = new Set<string>()
  private readonly listeners = new Map<string, Set<(event: ServiceEvent) => void>>()

  constructor(private readonly store: StudioStore, private readonly repos: StoryRepoManager,
    private readonly settingsService: Pick<SettingsService, 'resolve'>,
    options: StoryEngineOptions<KyselySteeringStore> & { steeringStore: KyselySteeringStore }) {
    options.steeringStore.observeChanges(key => this.emit({ ...key, type: 'steering_changed' }))
    this.engine = new StoryEngine<KyselySteeringStore>({
      ...options,
      resolveRoleProfiles: async key => (await this.settings(key)).roleProfiles,
      onEvent: event => this.emit(event),
    })
    this.inspector = new StoryInspectorService(repos, (key, history) => this.inspectStoryRevision(key, history))
  }

  private settings(key: ThreadKey) {
    return this.settingsService.resolve(key.ownerId, key.threadId)
  }

  private emit(event: ServiceEvent) {
    for (const listener of this.listeners.get(keyOf(event)) ?? []) {
      try { listener(event) } catch { /* Disconnecting clients never interrupt a Turn. */ }
    }
  }

  private changed(key: ThreadKey) { this.emit({ ...key, type: 'thread_changed' }) }

  async subscribeEvents(key: ThreadKey, listener: (event: ServiceEvent) => void) {
    await this.store.getThread(key.ownerId, key.threadId)
    const id = keyOf(key)
    const listeners = this.listeners.get(id) ?? new Set()
    listeners.add(listener)
    this.listeners.set(id, listeners)
    return () => {
      listeners.delete(listener)
      if (!listeners.size) this.listeners.delete(id)
    }
  }

  private async append(key: ThreadKey, kind: 'author_prompt' | 'author_response' | 'system_notice', body: string, payload?: unknown) {
    await this.store.appendMessage(key.ownerId, {
      id: randomUUID(), threadId: key.threadId, kind, body,
      payloadJson: payload === undefined ? null : JSON.stringify(payload), commitSha: null,
    })
    this.changed(key)
  }

  private async summarize(key: ThreadKey, inspection: ThreadInspection | null) {
    if (!inspection?.checkpointId || inspection.status === 'active') return
    const { checkpointId, status, commitSha, usage } = inspection
    await this.store.appendSummary(key.ownerId, {
      id: messageId(key, checkpointId, status), threadId: key.threadId, kind: 'turn_summary',
      body: 'Turn ' + status + (status === 'completed' ? ' · ' + commitSha.slice(0, 8) : ''),
      payloadJson: JSON.stringify({ status, usage, rescueRef: inspection.rescueRef }), commitSha,
    })
  }

  private async launch(key: ThreadKey, prepare: () => Promise<() => Promise<unknown>>) {
    const id = keyOf(key)
    if (this.running.has(id)) throw new StudioClientError(409, 'A Turn is already running for this Thread')
    this.running.add(id)
    try {
      const run = await prepare()
      // The service owns this invocation, not the lifetime of an HTTP request.
      void (async () => {
        try {
          await run()
        } catch (error) {
          await this.append(key, 'system_notice', error instanceof Error ? error.message : 'Turn failed')
        } finally {
          try {
            await this.summarize(key, await this.engine.inspectThread({ ...key, historyLimit: 1 }))
          } finally {
            this.running.delete(id)
            this.changed(key)
          }
        }
      })().catch(error => console.error('Turn settlement failed', error))
    } catch (error) {
      this.running.delete(id)
      this.changed(key)
      throw error
    }
    this.changed(key)
  }

  async startTurn(input: StartRequest) {
    const { ownerId, threadId } = input
    const key = { ownerId, threadId }
    const objective = z.string().trim().min(1).max(100_000).parse(input.objective)
    await this.launch(key, async () => {
      const { thread, storyRoot } = await this.repos.resolveThread(ownerId, threadId)
      if (thread.archivedAt) throw new StudioClientError(409, 'Thread is archived')
      const previous = await this.engine.inspectThread({ ...key, historyLimit: 1 })
      if (previous && !['completed', 'cancelled'].includes(previous.status)) throw new StudioClientError(409, 'Resume the unfinished Turn first')
      if (previous?.checkpointId !== thread.forkedFromCheckpointId) await this.summarize(key, previous)
      const settings = await this.settings(key)
      const mode = z.enum(['collaborative', 'autonomous']).parse(input.mode ?? settings.mode)
      const limits = budgetSchema.parse({ ...settings.budget, ...input.budget })
      await this.append(key, 'author_prompt', objective, { mode })
      return () => this.engine.startTurn({ ...key, objective, mode, storyRoot, budget: limits })
    })
  }

  async inspectStagedDiff(key: ThreadKey, checkpointId: string) {
    return this.inspector.stagedDiff(key, checkpointId)
  }

  async resumeTurn(input: ResumeRequest) {
    const key = { ownerId: input.ownerId, threadId: input.threadId }
    await this.launch(key, async () => {
      const { thread } = await this.repos.resolveThread(key.ownerId, key.threadId)
      if (thread.archivedAt) throw new StudioClientError(409, 'Thread is archived')
      const previous = await this.engine.inspectThread({ ...key, historyLimit: input.rewind ? undefined : 1 })
      if (!previous) throw new StudioClientError(409, 'No resumable Turn')
      let selected: Pick<ThreadInspection, 'pendingAuthorPrompt' | 'usage' | 'budget'> = previous
      if (input.rewind) {
        const historical = previous.checkpoints.find(c => c.checkpointId === input.checkpointId)
        if (!historical || historical.checkpointId === previous.checkpointId || !historical.commitSha ||
            !historical.next.includes('await_author') || !historical.pendingAuthorPrompt)
          throw new StudioClientError(409, 'Select an earlier author checkpoint to rewind')
        if (previous.status === 'active') throw new StudioClientError(409, 'Pause or settle the active Turn before rewinding')
        selected = historical
      } else {
        if (!['paused', 'interrupted'].includes(previous.status)) throw new StudioClientError(409, 'No resumable Turn')
        if ((previous.pendingAuthorPrompt && !input.checkpointId) || (input.checkpointId && input.checkpointId !== previous.checkpointId)) throw new StudioClientError(409, 'The Thread checkpoint changed; reload before responding')
      }
      const response = parseResumeResponse(selected.pendingAuthorPrompt, input.response)
      if (selected.pendingAuthorPrompt?.kind === 'turn_pause' && selected.pendingAuthorPrompt.reason === 'budget') {
        if (response?.kind !== 'continue' || !response.budget ||
            !isBudgetIncrease(selected, response.budget, selected.pendingAuthorPrompt.limit)) {
          throw new StudioClientError(409, 'Increase the exhausted Turn budget above the current limit and usage')
        }
      }
      await this.settings(key)
      if (previous.checkpointId !== thread.forkedFromCheckpointId) await this.summarize(key, previous)
      if (input.rewind) await this.append(key, 'system_notice', 'Rewind to checkpoint ' + input.checkpointId, { checkpointId: input.checkpointId })
      if (response) await this.append(key, 'author_response', summarizeAuthorResponse(selected.pendingAuthorPrompt, response), response)
      return () => this.engine.resumeTurn({ ...input, response })
    })
  }

  async queueSteering(input: ThreadKey & { message: string }) {
    await this.store.getThread(input.ownerId, input.threadId)
    // The engine's accepting activity is authoritative; it rejects late or idle Steering.
    return this.engine.queueSteering(input)
  }

  async requestPause(key: ThreadKey) {
    await this.store.getThread(key.ownerId, key.threadId)
    const accepted = this.engine.requestPause(key)
    if (accepted) this.changed(key)
    return accepted
  }

  async cancelTurn(key: ThreadKey) {
    await this.store.getThread(key.ownerId, key.threadId)
    if (this.running.has(keyOf(key))) {
      const accepted = await this.engine.cancelTurn(key)
      if (accepted) this.changed(key)
      return accepted
    }
    const view = await this.engine.inspectThread({ ...key, historyLimit: 1 })
    if (!view || !['paused', 'interrupted'].includes(view.status)) return false
    await this.launch(key, async () => () => this.engine.cancelTurn(key))
    return true
  }

  /** Before serving requests, settle the durable summary for orphaned graph work.
   * The engine derives interrupted from checkpoint.next plus the absence of a live
   * invocation. Its resumable nodes reconcile Git idempotently (including a
   * promotion completed immediately before a process crash). */
  async recoverInterruptedThreads() {
    for (const { ownerId, id: threadId } of await this.store.listRecoveryThreads()) {
      const key = { ownerId, threadId }
      const inspection = await this.engine.inspectThread({ ...key, historyLimit: 1 })
      if (inspection?.status === 'interrupted') {
        const { storyRoot, thread } = await this.repos.resolveThread(ownerId, threadId)
        await this.engine.recoverInterruptedThread({ ...key, storyRoot, branchName: thread.branchName })
        await this.summarize(key, inspection)
      }
    }
  }

  async inspectStoryRevision(key: ThreadKey, includeHistory = false) {
    await this.store.getThread(key.ownerId, key.threadId)
    return this.engine.inspectThread({ ...key, historyLimit: includeHistory ? undefined : 1 })
  }

  async inspectThread(key: ThreadKey, includeHistory = false) {
    const thread = await this.store.getThread(key.ownerId, key.threadId)
    const busy = this.running.has(keyOf(key))
    const inspection = await this.engine.inspectThread({ ...key, historyLimit: includeHistory ? undefined : 1 })
    if (!busy && inspection?.checkpointId && inspection.checkpointId !== thread.forkedFromCheckpointId) {
      const id = messageId(key, inspection.checkpointId, inspection.status)
      if (!(await this.store.listMessages(key.ownerId, key.threadId)).some(message => message.id === id)) {
        await this.summarize(key, inspection)
      }
    }
    // Steering rows are themselves durable chat entries. Do not dual-write a message
    // that could be lost between enqueue and append, or become stale after delivery.
    const [messages, steering] = await Promise.all([
      this.store.listMessages(key.ownerId, key.threadId),
      this.store.listSteering(key.ownerId, key.threadId),
    ])
    const transcript = [...messages.filter(message => message.kind !== 'steering'),
      ...steering.map(row => ({
        id: row.id, ownerId: row.ownerId, threadId: row.threadId, createdAt: row.createdAt,
        kind: 'steering', body: row.message, commitSha: null,
        payloadJson: JSON.stringify({ status: row.status, awaitingSettlement: row.deliveryId !== null }),
      }))].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    return { inspection, messages: transcript, ...(thread.parentThreadId ? { ancestry: { parentThreadId: thread.parentThreadId, checkpointId: thread.forkedFromCheckpointId, commitSha: thread.forkedFromCommitSha } } : {}),
      defaultMode: z.enum(['collaborative', 'autonomous']).parse(thread.defaultMode), busy }
  }

  private async withLifecycle<T>(key: ThreadKey, mutate: () => Promise<T>): Promise<T> {
    const id = keyOf(key)
    if (this.lifecycle.has(id)) throw new StudioClientError(409, 'Another Thread lifecycle operation is in progress')
    this.lifecycle.add(id)
    try { return await mutate() } finally { this.lifecycle.delete(id) }
  }

  private async idleMutation<T>(key: ThreadKey, mutate: () => Promise<T>): Promise<T> {
    // Acquire the same exclusion as launch before the first await; hold it
    // through all Git, checkpoint and application-store cleanup.
    const id = keyOf(key)
    if (this.running.has(id)) throw new StudioClientError(409, 'A Turn is already running for this Thread')
    this.running.add(id)
    try {
      const inspection = await this.engine.inspectThread({ ...key, historyLimit: 1 })
      if (inspection && ['active', 'paused', 'interrupted'].includes(inspection.status)) {
        throw new StudioClientError(409, 'Settle or cancel the unfinished Turn first')
      }
      return await mutate()
    } finally {
      this.running.delete(id)
      this.changed(key)
    }
  }

  /** Shared exclusion for Publication and any other idle Thread operation. */
  async withIdleThread<T>(key: ThreadKey, mutate: () => Promise<T>): Promise<T> {
    await this.store.getThread(key.ownerId, key.threadId)
    return this.withLifecycle(key, () => this.idleMutation(key, mutate))
  }

  async archiveThread(key: ThreadKey) {
    await this.withIdleThread(key, () => this.repos.archiveThread(key.ownerId, key.threadId))
  }

  async deleteThread(key: ThreadKey) {
    await this.withIdleThread(key, async () => {
      // Refuse dirty worktrees before destroying any execution history. Keep
      // application identity until both other stores have been cleaned so a
      // partial failure can be retried through the same owner-scoped service.
      await this.repos.removeThreadWorktree(key.ownerId, key.threadId)
      await this.engine.deleteThreadCheckpoints(key)
      await this.store.deleteThread(key.ownerId, key.threadId)
    })
  }

  async forkThread(input: ForkRequest) {
    return this.withLifecycle(input, () => this.repos.serializeAttachments(() => this.createFork(input)))
  }

  private async createFork(input: ForkRequest) {
    const source = await this.store.getThread(input.ownerId, input.threadId)
    const { storyRoot, ...target } = await this.repos.prepareFork(input.ownerId, input.threadId, input.title)
    const result = await this.engine.forkThread({
      ownerId: input.ownerId, sourceThreadId: input.threadId, targetThreadId: target.id,
      targetStoryRoot: storyRoot, targetBranch: target.branchName, checkpointId: input.checkpointId,
    }, revision => this.repos.admitFork(input.ownerId, source.storyId, revision))
    await this.store.createThread(input.ownerId, { ...target, parentThreadId: source.id,
      baseSha: source.baseSha, forkedFromCheckpointId: result.sourceCheckpointId, forkedFromCommitSha: result.commitSha,
      defaultMode: source.defaultMode, roleOverridesJson: source.roleOverridesJson, budgetOverridesJson: source.budgetOverridesJson })
    return { threadId: target.id }
  }
}
