import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { StoryEngine, parseResumeResponse, type StoryEngineOptions, type ThreadInspection, type ThreadKey } from '@noveltea/engine'
import type { StudioStore, CatalogResource } from '../db/studio-store'
import { projectConversation, priorConversation } from './thread-conversation'
import type { KyselySteeringStore } from '../db/steering-store'
import type { StoryRepoManager } from './story-repo.server'
import type { SettingsService } from './settings.server'
import { StoryInspectorService } from './story-inspector.server'
import { budgetSchema } from './settings'
import { isBudgetIncrease } from './budget-increase'
import { summarizeAuthorResponse } from './author-response-summary'
import { StudioClientError } from './session.server'
import { newTrace, projectTrace, settleTrace, interruptedTrace, readTrace, type TurnTrace } from './turn-trace'
import { dashboardEventResponse } from './dashboard-http.server'
import type { ThreadActivity } from './thread-activity'
import type { ForkRequest, ResumeRequest, ServiceEvent, StartRequest, TurnService } from './turn-service'

const keyOf = (key: ThreadKey) => JSON.stringify([key.ownerId, key.threadId])
const messageId = (key: ThreadKey, checkpointId: string, status: string) =>
  createHash('sha256').update(JSON.stringify([keyOf(key), checkpointId, status])).digest('hex')

export class EmbeddedTurnService implements TurnService {
  readonly inspector: StoryInspectorService
  private readonly engine: StoryEngine<KyselySteeringStore>
  private readonly traces = new Map<string, TurnTrace>()
  private readonly pendingUsage = new Map<string, TurnTrace['usage']>()
  private readonly versions = new Map<string, number>()
  private readonly epoch = randomUUID()
  private readonly running = new Set<string>()
  private readonly executing = new Map<string, ThreadKey>()
  private readonly lifecycle = new Set<string>()
  private readonly listeners = new Map<string, Set<(event: ServiceEvent) => void>>()
  private readonly dashboardListeners = new Map<string, Set<(threadId?: string) => void>>()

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
    const id = keyOf(event)
    if (event.type === 'turn_started') {
      this.traces.set(id, newTrace(randomUUID(), event.kind, this.pendingUsage.get(id)))
      this.pendingUsage.delete(id)
    }
    else if (event.type !== 'thread_changed' && event.type !== 'steering_changed') {
      const trace = this.traces.get(id)
      if (trace) this.traces.set(id, projectTrace(trace, event))
    }
    const sequence = (this.versions.get(id) ?? 0) + 1
    this.versions.set(id, sequence)
    event = { ...event, activeTrace: this.traces.get(id) ?? null, traceVersion: { epoch: this.epoch, sequence } }
    if (['turn_started', 'thread_changed', 'author_prompt_ready', 'turn_settled'].includes(event.type)) this.dashboardChanged(event.ownerId, event.threadId)
    for (const listener of this.listeners.get(id) ?? []) {
      try { listener(event) } catch { /* Disconnecting clients never interrupt a Turn. */ }
    }
  }

  private dashboardChanged(ownerId: string, threadId?: string) {
    for (const listener of this.dashboardListeners.get(ownerId) ?? []) {
      try { listener(threadId) } catch { /* A disconnected Dashboard never interrupts a Turn. */ }
    }
  }

  subscribeDashboard(ownerId: string, listener: (threadId?: string) => void) {
    const listeners = this.dashboardListeners.get(ownerId) ?? new Set()
    listeners.add(listener)
    this.dashboardListeners.set(ownerId, listeners)
    return () => {
      listeners.delete(listener)
      if (!listeners.size) this.dashboardListeners.delete(ownerId)
    }
  }

  private async readActivity(ownerId: string, thread: { id: string; storyId: string }): Promise<ThreadActivity | null> {
    const key = { ownerId, threadId: thread.id }
    const identity = { threadId: thread.id, storyId: thread.storyId }
    if (this.executing.has(keyOf(key))) return { ...identity, status: 'active' }
    try {
      const view = await this.engine.inspectThreadStatus(key)
      if (view?.status === 'active' || view?.status === 'paused' || view?.status === 'interrupted')
        return { ...identity, status: view.status }
      return null
    } catch { return { ...identity, status: 'unavailable' } }
  }

  async activitySnapshot(ownerId: string, allowLocal: boolean): Promise<ThreadActivity[]> {
    const executing = [...this.executing.values()].filter(key => key.ownerId === ownerId).map(key => key.threadId)
    const candidates = await this.store.dashboard.activityCandidates(ownerId, allowLocal, executing)
    const threads: ThreadActivity[] = []
    for (let i = 0; i < candidates.length; i += 4) {
      const batch = await Promise.all(candidates.slice(i, i + 4).map(thread => this.readActivity(ownerId, thread)))
      threads.push(...batch.flatMap(thread => thread ? [thread] : []))
    }
    return threads
  }

  dashboardEvents(ownerId: string, signal: AbortSignal, allowLocal = false) {
    return dashboardEventResponse({
      subscribe: listener => this.subscribeDashboard(ownerId, listener),
      snapshot: () => this.activitySnapshot(ownerId, allowLocal),
      lookup: async threadId => {
        const thread = await this.store.dashboard.activityThread(ownerId, allowLocal, threadId)
        return thread ? this.readActivity(ownerId, thread) : null
      },
    }, signal)
  }

  async dashboard(ownerId: string, allowLocal: boolean) {
    const { candidates, ...catalog } = await this.store.dashboard.read(ownerId, allowLocal)
    // Candidate selection is bounded in SQL; even in private-worker mode
    // this is one RPC, with at most four concurrent current-state reads.
    const attention = []
    for (let i = 0; i < candidates.length; i += 4) {
      const batch = await Promise.all(candidates.slice(i, i + 4).map(async thread => {
        try {
          const view = await this.engine.inspectThreadStatus({ ownerId, threadId: thread.id })
          if (!view || !['active', 'paused', 'interrupted'].includes(view.status)) return null
          return { ...thread, ...view }
        } catch {
          // A single damaged checkpoint must not hide the other Stories.
          return { ...thread, status: 'unavailable' as const, promptKind: null }
        }
      }))
      attention.push(...batch.flatMap(row => row ? [row] : []))
    }
    return { ...catalog, attention }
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

  private async summarize(key: ThreadKey, inspection: ThreadInspection | null, crash = false) {
    if (!inspection?.checkpointId || inspection.status === 'active') return
    const { checkpointId, status, commitSha, usage } = inspection
    const id = keyOf(key)
    const active = this.traces.get(id)
    const trace = active ? settleTrace(active, inspection) : crash ? interruptedTrace(messageId(key, checkpointId, status), inspection) : undefined
    const primary = messageId(key, checkpointId, status)
    const existing = active ? (await this.store.listMessages(key.ownerId, key.threadId)).find(m => m.id === primary) : undefined
    const summaryId = active && existing && readTrace(existing.payloadJson)?.id !== active.id
      ? messageId(key, checkpointId, status + ':' + active.id) : primary
    await this.store.appendSummary(key.ownerId, {
      id: summaryId, threadId: key.threadId, kind: 'turn_summary',
      body: 'Turn ' + status + (status === 'completed' ? ' · ' + commitSha.slice(0, 8) : ''),
      payloadJson: JSON.stringify({ status, usage, rescueRef: inspection.rescueRef,
        committedUnits: inspection.plan.filter(unit => unit.status === 'committed').length,
        ...(status === 'completed' && inspection.assistantResponse ? {
          assistantResponse: { id: messageId(key, checkpointId, 'assistant_message'), body: inspection.assistantResponse },
        } : {}),
        ...(trace ? { trace } : {}) }), commitSha,
    })
    if (active && this.traces.get(id) === active) this.traces.delete(id)
  }

  private async launch(key: ThreadKey, prepare: () => Promise<() => Promise<unknown>>) {
    const id = keyOf(key)
    if (this.running.has(id)) throw new StudioClientError(409, 'A Turn is already running for this Thread')
    this.running.add(id)
    try {
      const run = await prepare()
      this.executing.set(id, key)
      // The service owns this invocation, not the lifetime of an HTTP request.
      void (async () => {
        try {
          await run()
        } catch (error) {
          await this.append(key, 'system_notice', error instanceof Error ? error.message : 'Turn failed', { severity: 'error' })
        } finally {
          try {
            await this.summarize(key, await this.engine.inspectThread({ ...key, historyLimit: 1 }))
          } finally {
            this.executing.delete(id)
            this.running.delete(id)
            this.pendingUsage.delete(id)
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
      await this.store.assertActiveThread(key.ownerId, key.threadId)
      const { thread, storyRoot } = await this.repos.resolveThread(ownerId, threadId)
      const previous = await this.engine.inspectThread({ ...key, historyLimit: 1 })
      if (previous && !['completed', 'cancelled'].includes(previous.status)) throw new StudioClientError(409, 'Resume the unfinished Turn first')
      if (previous?.checkpointId !== thread.forkedFromCheckpointId) await this.summarize(key, previous)
      const settings = await this.settings(key)
      const mode = z.enum(['collaborative', 'autonomous']).parse(input.mode ?? settings.mode)
      const limits = budgetSchema.parse({ ...settings.budget, ...input.budget })
      const conversation = priorConversation(await this.store.listMessages(key.ownerId, key.threadId))
      await this.append(key, 'author_prompt', objective, { mode })
      return () => this.engine.startTurn({ ...key, objective, conversation, mode, storyRoot, budget: limits })
    })
  }

  async inspectStagedDiff(key: ThreadKey, checkpointId: string) {
    return this.inspector.stagedDiff(key, checkpointId)
  }

  async resumeTurn(input: ResumeRequest) {
    const key = { ownerId: input.ownerId, threadId: input.threadId }
    await this.launch(key, async () => {
      await this.store.assertActiveThread(key.ownerId, key.threadId)
      const { thread } = await this.repos.resolveThread(key.ownerId, key.threadId)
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
      this.pendingUsage.set(keyOf(key), selected.usage)
      return () => this.engine.resumeTurn({ ...input, response })
    })
  }

  async queueSteering(input: ThreadKey & { message: string }) {
    await this.store.assertActiveThread(input.ownerId, input.threadId)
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
    const thread = await this.store.assertActiveThread(key.ownerId, key.threadId)
    if (this.running.has(keyOf(key))) {
      const accepted = await this.engine.cancelTurn(key)
      if (accepted) this.changed(key)
      return accepted
    }
    const view = await this.engine.inspectThread({ ...key, historyLimit: 1 })
    if (!view || !['paused', 'interrupted'].includes(view.status)) return false
    await this.launch(key, async () => {
      if (view.checkpointId !== thread.forkedFromCheckpointId) await this.summarize(key, view)
      this.pendingUsage.set(keyOf(key), view.usage)
      return () => this.engine.cancelTurn(key)
    })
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
        await this.summarize(key, inspection, true)
      }
    }
  }

  async inspectStoryRevision(key: ThreadKey, includeHistory = false) {
    await this.store.getThread(key.ownerId, key.threadId)
    return this.engine.inspectThread({ ...key, historyLimit: includeHistory ? undefined : 1 })
  }

  async inspectThread(key: ThreadKey, includeHistory = false) {
    const thread = await this.store.getThread(key.ownerId, key.threadId)
    const id = keyOf(key)
    let sequence = this.versions.get(id) ?? 0
    const busy = this.running.has(id)
    let activeTrace = this.traces.get(id) ?? null
    const inspection = await this.engine.inspectThread({ ...key, historyLimit: includeHistory ? undefined : 1 })
    if (!busy && !this.running.has(id) && sequence === (this.versions.get(id) ?? 0) && inspection?.checkpointId && inspection.checkpointId !== thread.forkedFromCheckpointId) {
      const summaryId = messageId(key, inspection.checkpointId, inspection.status)
      if (activeTrace || !(await this.store.listMessages(key.ownerId, key.threadId)).some(message => message.id === summaryId)) {
        if (!this.running.has(id) && sequence === (this.versions.get(id) ?? 0))
          await this.summarize(key, inspection, inspection.status === 'interrupted' && !activeTrace)
        if (activeTrace && !this.traces.has(id)) {
          this.changed(key)
          sequence = this.versions.get(id) ?? 0
          activeTrace = null
        }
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
    return { inspection, messages: projectConversation(transcript), ...(thread.parentThreadId ? { ancestry: { parentThreadId: thread.parentThreadId, checkpointId: thread.forkedFromCheckpointId, commitSha: thread.forkedFromCommitSha } } : {}),
      defaultMode: z.enum(['collaborative', 'autonomous']).parse(thread.defaultMode), busy, activeTrace, traceVersion: { epoch: this.epoch, sequence } }
  }

  private async withLifecycle<T>(key: ThreadKey, mutate: () => Promise<T>): Promise<T> {
    const id = keyOf(key)
    if (this.lifecycle.has(id)) throw new StudioClientError(409, 'Another Thread lifecycle operation is in progress')
    this.lifecycle.add(id)
    try { return await mutate() } finally { this.lifecycle.delete(id) }
  }

  private async idleMutation<T>(key: ThreadKey, mutate: () => Promise<T>, deletesThread = false, allowUnfinished = false): Promise<T> {
    // Acquire the same exclusion as launch before the first await; hold it
    // through all Git, checkpoint and application-store cleanup.
    const id = keyOf(key)
    if (this.running.has(id)) throw new StudioClientError(409, 'A Turn is already running for this Thread')
    this.running.add(id)
    let succeeded = false
    try {
      const inspection = await this.engine.inspectThread({ ...key, historyLimit: 1 })
      if (inspection && (inspection.status === 'active' || (!allowUnfinished && ['paused', 'interrupted'].includes(inspection.status)))) {
        throw new StudioClientError(409, 'Settle or cancel the unfinished Turn first')
      }
      const result = await mutate()
      succeeded = true
      return result
    } finally {
      this.running.delete(id)
      // A successfully deleted Thread has no durable view to refresh.
      if (!deletesThread || !succeeded) this.changed(key)
      else { this.versions.delete(id); this.dashboardChanged(key.ownerId, key.threadId) }
    }
  }

  /** Shared exclusion for Publication and any other idle Thread operation. */
  async withIdleThread<T>(key: ThreadKey, mutate: () => Promise<T>): Promise<T> {
    await this.store.getThread(key.ownerId, key.threadId)
    return this.withLifecycle(key, () => this.idleMutation(key, mutate))
  }

  async archiveThread(key: ThreadKey) {
    await this.withIdleThread(key, async () => {
      await this.assertPublicationSettled(key)
      await this.repos.quiesceThread(key.ownerId, key.threadId)
      await this.repos.archiveThread(key.ownerId, key.threadId)
    })
  }

  async deleteThread(key: ThreadKey) {
    await this.store.getThread(key.ownerId, key.threadId)
    await this.withLifecycle(key, () => this.idleMutation(key, async () => {
      // Refuse dirty worktrees before destroying any execution history. Keep
      // application identity until both other stores have been cleaned so a
      // partial failure can be retried through the same owner-scoped service.
      await this.repos.serializeAttachments(async () => {
        await this.assertPublicationSettled(key)
        await this.repos.quiesceThread(key.ownerId, key.threadId)
        await this.repos.preflightThreadDeletion(key.ownerId, key.threadId)
        await this.deleteThreadLocked(key)
      })
    }, true))
  }

  private async assertPublicationSettled(key: ThreadKey) {
    if ((await this.store.getPublication(key.ownerId, key.threadId))?.phase === 'pending')
      throw new StudioClientError(409, 'Reconcile the pending Publication before archiving or deleting.')
  }

  private async deleteThreadLocked(key: ThreadKey) {
    // Keep the row archived and addressable for retry after a partially completed cleanup.
    await this.store.setCatalogArchive(key.ownerId, 'thread', key.threadId, true)
    await this.repos.removeThreadWorktreeLocked(key.ownerId, key.threadId)
    await this.engine.deleteThreadCheckpoints(key)
    await this.repos.removeThreadOwnedState(key.ownerId, key.threadId)
    await this.store.deleteThread(key.ownerId, key.threadId)
    this.traces.delete(keyOf(key))
  }

  async catalogLifecycle(ownerId: string, kind: CatalogResource, id: string, action: 'archive' | 'restore' | 'delete') {
    if (kind === 'thread') {
      const key = { ownerId, threadId: id }
      const thread = await this.store.getThread(ownerId, id)
      const story = await this.store.getStory(ownerId, thread.storyId)
      await this.repos.assertCatalogAllowed(ownerId, story.repositoryId)
      if (action === 'archive') return this.archiveThread(key)
      if (action === 'delete') return this.deleteThread(key)
      return this.withLifecycle(key, () => this.idleMutation(key, () => this.repos.serializeAttachments(async () => {
        // A failed destructive cleanup must not resurrect an unusable attachment.
        await this.repos.resolveThread(ownerId, id)
        await this.store.setCatalogArchive(ownerId, kind, id, false)
      }), false, true))
    }
    await this.repos.serializeAttachments(async () => {
      const story = kind === 'story' ? await this.store.getStory(ownerId, id) : undefined
      const repository = await this.repos.assertCatalogAllowed(ownerId, story?.repositoryId ?? id)
      const stories = story ? [story] : await this.store.repositoryStories(ownerId, id)
      const keys: ThreadKey[] = []
      for (const story of stories) for (const thread of await this.store.listThreads(ownerId, story.id, true))
        keys.push({ ownerId, threadId: thread.id })
      // Acquire every descendant's lifecycle/Turn exclusion before mutating any
      // catalog row. Attachment serialization prevents new Stories/Threads/forks.
      const lock = async (index: number): Promise<void> => {
        const key = keys[index]
        if (key) return this.withLifecycle(key, () => this.idleMutation(key, () => lock(index + 1), action === 'delete', action === 'restore'))
        if (action === 'restore') {
          await this.repos.assertRepositoryRestorable(ownerId, repository.id)
          for (const key of keys) {
            const thread = await this.store.getThread(ownerId, key.threadId)
            const story = await this.store.getStory(ownerId, thread.storyId)
            // Independently archived descendants remain inaccessible for authoring.
            if (!thread.archivedAt && (kind === 'story' || !story.archivedAt))
              await this.repos.resolveThread(ownerId, key.threadId)
          }
          await this.store.setCatalogArchive(ownerId, kind, id, false)
          return
        }
        for (const key of keys) await this.assertPublicationSettled(key)
        if (action === 'archive') {
          for (const key of keys) await this.repos.quiesceThread(ownerId, key.threadId)
          await this.store.setCatalogArchive(ownerId, kind, id, true)
          return
        }
        for (const key of keys) await this.repos.quiesceThread(ownerId, key.threadId)
        for (const key of keys) await this.repos.preflightThreadDeletion(ownerId, key.threadId)
        if (kind === 'repository') {
          const expected = await Promise.all(keys.map(async key => (await this.store.getThread(ownerId, key.threadId)).worktreePath))
          await this.repos.preflightRepositoryDeletion(ownerId, id, expected)
        }
        await this.store.setCatalogArchive(ownerId, kind, id, true)
        for (const key of keys) await this.deleteThreadLocked(key)
        for (const story of stories) {
          await this.repos.removeStoryInitialization(ownerId, story.id)
          await this.store.deleteCatalogParent(ownerId, 'story', story.id)
        }
        if (kind === 'repository') {
          await this.repos.removeRepositoryStorage(ownerId, id)
          await this.store.deleteCatalogParent(ownerId, kind, id)
        }
      }
      try { await lock(0) }
      finally { this.dashboardChanged(ownerId) }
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
    }, (revision, phase) => this.repos.admitFork(input.ownerId, source.storyId, revision, phase))
    await this.store.createThread(input.ownerId, { ...target, parentThreadId: source.id,
      baseSha: source.baseSha, publicationTargetBranch: source.publicationTargetBranch, publicationTargetState: source.publicationTargetState, forkedFromCheckpointId: result.sourceCheckpointId, forkedFromCommitSha: result.commitSha,
      defaultMode: source.defaultMode, roleOverridesJson: source.roleOverridesJson, budgetOverridesJson: source.budgetOverridesJson })
    this.dashboardChanged(input.ownerId, target.id)
    return { threadId: target.id }
  }
}
