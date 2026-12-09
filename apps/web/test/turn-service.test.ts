import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Pool } from 'pg'
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres'
import { withDisposablePostgres } from '../src/db/disposable-postgres'
import type { DatabaseOptions } from '../src/db/kysely-connection'
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite'
import { ACTIVE_NOVELTEA_SKILLS, piSessionPathSegment, type PiRunRequest, type PiRuntimeProvider } from '@noveltea/engine'
import { openCurrentTestDatabase as openMigratedDatabase } from './current-schema-fixture'
import { StudioStore } from '../src/db/studio-store'
import { KyselySteeringStore } from '../src/db/steering-store'
import { StoryRepoManager } from '../src/lib/story-repo.server'
import { SettingsService } from '../src/lib/settings.server'
import { EmbeddedTurnService } from '../src/lib/embedded-turn-service.server'
import { threadEventResponse, threadTurnResponse } from '../src/lib/turn-http.server'
import { PiVault } from '../src/lib/pi-credentials.server'
import { PublicationService } from '../src/lib/publication.server'
import { GitHosting } from '../src/lib/git-hosting.server'
import { workerFixture } from './worker-fixture'
import { newTrace, projectTrace, readTrace } from '../src/lib/turn-trace'
import type { TurnService, ThreadView, ServiceEvent } from '../src/lib/turn-service'

const record = (type: string, name: string, fields: string, body: string) =>
  `---\nschema: '0.1'\ntype: ${type}\nid: ${type}.${name}\ntitle: ${name}\nstatus: draft\ndecisions: []\n${fields}---\n${body}\n`
async function tool(request: PiRunRequest, name: string, args: Record<string, unknown> = {}) {
  if (name === "submit_review" && !("dispositions" in args) && Array.isArray(args.blockers)) {
    const prior = JSON.parse(request.prompt.match(/Previous unresolved findings \(JSON\): (.*)\n/)?.[1] ?? "[]") as { id: string; summary: string }[];
    const summaries = args.blockers as string[];
    args = { ...args, blockers: summaries.filter(summary => !prior.some(f => f.summary === summary)).map(summary => ({
      summary, paths: ["characters/mara.md"], evidence: summary, resolution: summary,
    })), dispositions: prior.map(f => ({ id: f.id, status: summaries.includes(f.summary) ? "unresolved" : "resolved", evidence: "Scripted current-revision check" })) };
  }
  const match = request.tools.find(candidate => candidate.name === name)
  assert.ok(match, 'Expected tool ' + name)
  return match.execute('scripted', args, undefined, undefined, {} as Parameters<typeof match.execute>[4])
}
const frameBuffers = new WeakMap<ReadableStreamDefaultReader<Uint8Array>, { pending: string; decoder: TextDecoder }>()
async function readFrame(reader: ReadableStreamDefaultReader<Uint8Array>) {
  let buffer = frameBuffers.get(reader)
  if (!buffer) { buffer = { pending: '', decoder: new TextDecoder() }; frameBuffers.set(reader, buffer) }
  while (!buffer.pending.includes('\n\n')) {
    const next = await reader.read()
    assert.equal(next.done, false)
    buffer.pending += buffer.decoder.decode(next.value, { stream: true })
  }
  const end = buffer.pending.indexOf('\n\n')
  const frame = buffer.pending.slice(0, end)
  buffer.pending = buffer.pending.slice(end + 2)
  const match = /^event: (\w+)\ndata: (.+)$/.exec(frame)
  assert.ok(match, frame)
  return { name: match[1], data: JSON.parse(match[2]!) }
}

test('Turn API and SSE use real Git, native validation, durable checkpoints and current role profiles', { timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'studio-service-'))
  const source = join(root, 'repo')
  const skillsDir = join(root, 'skills')
  const db = await openMigratedDatabase({ backend: 'sqlite', path: join(root, 'app.sqlite') })
  let saver = SqliteSaver.fromConnString(join(root, 'checkpoints.sqlite'))
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = []
  let crashWorker: Awaited<ReturnType<typeof workerFixture>> | undefined
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let plannerStarted!: () => void
  const plannerReady = new Promise<void>(resolve => { plannerStarted = resolve })
  let steeringPlannerStarted!: () => void
  const steeringPlannerReady = new Promise<void>(resolve => { steeringPlannerStarted = resolve })
  let releaseSteeringPlanner!: () => void
  const steeringPlannerGate = new Promise<void>(resolve => { releaseSteeringPlanner = resolve })
  let pauseWriterStarted!: (signal: AbortSignal) => void
  const pauseWriterReady = new Promise<AbortSignal>(resolve => { pauseWriterStarted = resolve })
  let releasePauseWriter!: () => void
  const pauseWriterGate = new Promise<void>(resolve => { releasePauseWriter = resolve })
  let cancelWriterStarted!: (signal: AbortSignal) => void
  const cancelWriterReady = new Promise<AbortSignal>(resolve => { cancelWriterStarted = resolve })
  try {
    await mkdir(join(source, 'characters'), { recursive: true })
    await mkdir(join(source, 'creative-direction'))
    await writeFile(join(source, 'characters/mara.md'), record('character', 'mara', 'motivation: Bring the boats home.\n', 'Mara watches the harbr.'))
    await writeFile(join(source, 'creative-direction/harbor.md'), record('creative-direction', 'harbor',
      'premise: A watchkeeper races the tide.\ncentral_conflict: The fleet cannot see the fog bank.\ngenre: Adventure\ntone: Quiet tension\nplayer_experience: Warn the fleet.\nscope: One evening on the quay.\n', 'Mara keeps watch.'))
    for (const name of ACTIVE_NOVELTEA_SKILLS) {
      if (name === "nt-narrative-review") {
        await mkdir(join(skillsDir, name, "references"), { recursive: true });
        for (const procedure of ["continuity.md", "player-experience.md", "narrative-craft.md"]) {
          await writeFile(join(skillsDir, name, "references", procedure), "# " + procedure + " procedure");
        }
      }
      await mkdir(join(skillsDir, name), { recursive: true })
      await writeFile(join(skillsDir, name, 'SKILL.md'), '# ' + name)
    }
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
    git(source, 'init', '-qb', 'main')
    git(source, 'config', 'user.name', 'Studio Test')
    git(source, 'config', 'user.email', 'studio@example.test')
    git(source, 'add', '.'); git(source, 'commit', '-qm', 'Initial')
    const base = git(source, 'rev-parse', 'HEAD')
    const store = new StudioStore(db.shared)
    const ownerId = 'owner'
    await store.ensureUser({ id: ownerId, email: 'owner@test.invalid', name: 'Owner', role: 'admin' })
    const profiles = (modelId: string) => [
      { id: 'plan', name: 'Plan', provider: 'test', modelId, thinking: 'medium', scopes: ['planner', 'reviewer'] },
      { id: 'author', name: 'Author', provider: 'test', modelId: 'author', thinking: 'high', scopes: ['author'] },
    ]
    await store.setSettings(ownerId, profiles('first'), { maxTokens: 500 })
    const repos = new StoryRepoManager(store, join(root, 'data'))
    const story = await repos.createStory(ownerId, { title: 'Harbor', sourceKind: 'local', repoPath: source })
    const [thread] = await store.listThreads(ownerId, story.id)
    assert.ok(thread)
    const key = { ownerId, threadId: thread.id }
    // Persist Thread configuration through the existing owner-scoped DB transaction seam.
    await db.shared.withWriteTransaction([{ ...key, kind: 'thread', id: key.threadId }], async tx => {
      await tx.updateTable('threads').set({ roleOverridesJson: JSON.stringify(profiles('override')),
        budgetOverridesJson: JSON.stringify({ maxTokens: 300 }) }).where('id', '=', key.threadId).execute()
    })
    let calls = 0
    let runtime: PiRuntimeProvider = { async run(request) {
      calls++
      if (calls === 1) {
        assert.deepEqual(request.roleConfig, { model: 'test/override', thinking: 'medium' })
        assert.equal(request.remainingBudget.maxTokens, 300)
        plannerStarted()
        await gate
        await tool(request, 'dispatch_units', { units: [{ objective: 'Fix typo', skills: ['nt-narrative-composition'], review: 'trivial' }] })
      } else if (calls === 2) {
        assert.deepEqual(request.roleConfig, { model: 'test/author', thinking: 'high' })
        await tool(request, 'edit', { path: '/story/characters/mara.md', oldText: 'harbr', newText: 'harbor' })
      } else if (calls === 3) {
        assert.match(request.prompt, /Keep the harbor quiet/)
        const row = (await store.listSteering(ownerId, thread.id))[0]!
        assert.equal(row.status, 'delivered')
        assert.ok(row.deliveryId)
        steeringPlannerStarted()
        await steeringPlannerGate
        await tool(request, 'dispatch_units', { units: [{ objective: 'Quiet the harbor', skills: ['nt-narrative-composition'], review: 'trivial' }] })
      } else if (calls === 4) {
        assert.match(request.prompt, /Quiet the harbor/)
        await tool(request, 'edit', { path: '/story/characters/mara.md', oldText: 'the harbor', newText: 'the quiet harbor' })
      } else if (calls === 7) {
        await tool(request, 'ask_author', { summary: 'Choose a name', questions: [
          { id: 'name', prompt: 'What is the harbor called?', allowFreeText: true },
        ] })
      } else if (calls === 9) {
        throw new Error('Simulated Pi interruption')
      } else if (calls === 11 || calls === 14) {
        await tool(request, 'dispatch_units', { units: [{ objective: 'Polish description', skills: ['nt-narrative-composition'], review: 'trivial' }] })
      } else if (calls === 12) {
        await tool(request, 'edit', { path: '/story/characters/mara.md', oldText: 'watches', newText: 'scans' })
        pauseWriterStarted(request.signal)
        await pauseWriterGate
      } else if (calls === 15) {
        await tool(request, 'edit', { path: '/story/characters/mara.md', oldText: 'scans', newText: 'unfinished' })
        cancelWriterStarted(request.signal)
        if (!request.signal.aborted) await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }))
        request.signal.throwIfAborted()
      } else {
        if (calls === 6) assert.equal(request.remainingBudget.maxTokens, 250)
        if (calls === 5) assert.doesNotMatch(request.prompt, /Keep the harbor quiet/)
        assert.equal(request.roleConfig.model, calls === 5 ? 'test/override' : 'test/second')
        await tool(request, 'complete_turn', { response: "Done." })
      }
      return { tokens: 7, costUsd: 0.01 }
    } }
    const settings = new SettingsService(store, async () => ({ models: ['first', 'override', 'second', 'author'].map(id => ({ provider: 'test', id, thinkingLevels: ['medium', 'high'] })), message: null }))
    const createService = () => new EmbeddedTurnService(store, repos, settings, { runtime, checkpointer: saver, skillsDir, steeringStore: new KyselySteeringStore(db.shared) })
    let service: EmbeddedTurnService | Awaited<ReturnType<typeof workerFixture>>['turns'] = createService()
    const connect = async () => {
      const signal = new AbortController().signal
      const response = await (crashWorker ? crashWorker.turns.eventResponse(key, signal) : threadEventResponse(service, key, signal))
      assert.match(response.headers.get('content-type')!, /text\/event-stream/)
      const reader = response.body!.getReader()
      readers.push(reader)
      const first = await readFrame(reader)
      assert.equal(first.name, 'snapshot')
      return { reader, view: first.data as ThreadView }
    }
    const post = (objective: string, mode: 'collaborative' | 'autonomous') => threadTurnResponse(service, key,
      new Request('http://localhost/turn', { method: 'POST', body: JSON.stringify({ objective, mode }) }))
    const inspect = async () => (await (await threadTurnResponse(service, key, new Request('http://localhost/turn'))).json()) as ThreadView
    const control = (action: object) => threadTurnResponse(service, key, new Request('http://localhost/turn', { method: 'POST', body: JSON.stringify(action) }))
    const resume = (checkpointId: string, response?: { kind: 'continue' }) => threadTurnResponse(service, key, new Request('http://localhost/turn', { method: 'PATCH', body: JSON.stringify({ checkpointId, response }) }))
    const first = await connect()
    assert.deepEqual(first.view.messages, [])
    assert.equal((await post('Fix the harbor typo', 'collaborative')).status, 202)
    const events: ServiceEvent[] = []
    while (!events.some(event => event.type === 'node_started')) {
      events.push((await readFrame(first.reader)).data)
    }
    assert.equal((await post('Duplicate Turn', 'autonomous')).status, 409)
    await assert.rejects(service.deleteThread(key), /already running/)
    const activeStory = await store.getStory(key.ownerId, (await store.getThread(key.ownerId, key.threadId)).storyId)
    await assert.rejects(service.catalogLifecycle(key.ownerId, 'story', activeStory.id, 'archive'), /already running/)
    await assert.rejects(service.catalogLifecycle(key.ownerId, 'repository', activeStory.repositoryId, 'delete'), /already running/)
    const mid = await connect()
    assert.equal(mid.view.busy, true)
    assert.equal(mid.view.inspection?.status, 'active')
    assert.ok(mid.view.activeTrace?.steps.some(step => step.kind === 'node'))
    assert.equal(mid.view.activeTrace?.id, events.find(event => event.type === 'turn_started')?.activeTrace?.id)
    assert.equal((await inspect()).activeTrace?.id, mid.view.activeTrace?.id)
    assert.deepEqual(mid.view.messages.map(m => m.body), ['Fix the harbor typo'])
    await mid.reader.cancel()
    await plannerReady
    assert.deepEqual((await service.dashboard(ownerId, true)).attention.map(t => [t.id, t.status, t.promptKind]), [[thread.id, 'active', null]])
    assert.equal((await control({ action: 'steer', message: 'Keep the harbor quiet' })).status, 202)
    const queued = await store.listSteering(ownerId, thread.id)
    assert.equal(queued.length, 1)
    assert.equal(queued[0]?.status, 'pending')
    assert.deepEqual((await inspect()).messages.filter(m => m.kind === 'steering').map(m => [m.id, JSON.parse(m.payloadJson!).status]), [[queued[0]?.id, 'pending']])
    release()
    await steeringPlannerReady
    const liveDelivery = await connect()
    assert.equal(liveDelivery.view.busy, true)
    assert.equal(JSON.parse(liveDelivery.view.messages.find(m => m.id === queued[0]!.id)!.payloadJson!).status, 'delivered')
    await liveDelivery.reader.cancel()
    while (events.filter(event => event.type === 'steering_changed').length < 2) {
      events.push((await readFrame(first.reader)).data)
    }
    const appendSummary = store.appendSummary.bind(store)
    let failedSummary = false
    store.appendSummary = async (...args: Parameters<typeof store.appendSummary>) => {
      if (!failedSummary) { failedSummary = true; throw new Error('Injected summary write failure') }
      return appendSummary(...args)
    }
    releaseSteeringPlanner()
    while (!events.some(event => event.type === 'turn_settled')) {
      events.push((await readFrame(first.reader)).data)
    }
    let view = await inspect()
    while (view.busy) { await delay(10); view = await inspect() }
    store.appendSummary = appendSummary
    assert.equal(failedSummary, true)
    assert.equal(view.inspection?.status, 'completed', JSON.stringify(view.messages))
    assert.deepEqual((await service.dashboard(ownerId, true)).attention, [])
    assert.equal(view.inspection?.mode, 'collaborative')
    assert.equal(view.inspection?.usage.tokens, 35)
    assert.deepEqual(view.messages.map(m => m.kind), ['author_prompt', 'steering', 'turn_summary', 'assistant_message'])
    assert.equal(view.activeTrace, null)
    assert.equal(view.messages.at(-1)?.body, 'Done.')
    const firstTrace = readTrace(view.messages[2]!.payloadJson)
    assert.equal(firstTrace?.id, mid.view.activeTrace?.id)
    assert.equal(firstTrace?.status, 'completed')
    assert.equal(JSON.parse(view.messages[2]!.payloadJson!).committedUnits, 2)
    assert.equal(firstTrace?.usage.tokens, 35)
    assert.ok(firstTrace?.steps.some(step => step.kind === 'checkpoint'))
    assert.equal(view.messages[2]?.commitSha, git(thread.worktreePath, 'rev-parse', 'HEAD'))
    assert.equal(git(thread.worktreePath, 'status', '--porcelain'), '')
    assert.equal(git(source, 'rev-parse', 'HEAD'), base)
    assert.match(await readFile(join(thread.worktreePath, 'characters/mara.md'), 'utf8'), /watches the quiet harbor/)
    assert.deepEqual((await store.listSteering(ownerId, thread.id)).map(s => [s.status, s.deliveryId]), [['delivered', null]])
    assert.equal(JSON.parse(view.messages[1]!.payloadJson!).status, 'delivered')
    const types = events.map(e => e.type)
    for (const type of ['turn_started', 'unit_dispatched', 'draft_snapshotted', 'validation_completed', 'usage_updated', 'checkpoint_committed', 'turn_settled']) assert.ok(types.includes(type as ServiceEvent['type']), type)
    assert.ok(types.filter(type => type === 'steering_changed').length >= 3)
    assert.ok(types.indexOf('draft_snapshotted') < types.indexOf('checkpoint_committed'))
    assert.ok(types.indexOf('checkpoint_committed') < types.indexOf('turn_settled'))
    const reconnected = await connect()
    assert.deepEqual(reconnected.view.messages, view.messages)
    await first.reader.cancel(); await reconnected.reader.cancel()
    assert.deepEqual((await inspect()).messages, view.messages)
    await assert.rejects(service.queueSteering({ ...key, message: 'Too late' }), /active Turn/)
    await store.setSettings(ownerId, profiles('second'), { maxTokens: 400 })
    await db.shared.withWriteTransaction([{ ...key, kind: 'thread', id: key.threadId }], async tx => {
      await tx.updateTable('threads').set({ roleOverridesJson: '{}', budgetOverridesJson: JSON.stringify({ maxTokens: 250 }) }).where('id', '=', key.threadId).execute()
    })
    assert.equal((await post('Check the harbor', 'autonomous')).status, 202)
    do { await delay(10); view = await inspect() } while (view.busy)
    assert.equal(view.inspection?.mode, 'autonomous')
    assert.deepEqual(view.messages.map(m => m.kind), ['author_prompt', 'steering', 'turn_summary', 'assistant_message', 'author_prompt', 'turn_summary', 'assistant_message'])
    assert.notEqual(readTrace(view.messages.at(-2)!.payloadJson)?.id, firstTrace?.id)
    assert.equal(calls, 6)
    assert.equal(view.inspection?.status, 'completed')
    assert.deepEqual((await inspect()).messages, view.messages)
    const fork = await service.forkThread({ ...key, title: 'Alternate', checkpointId: view.inspection!.checkpointId! })
    const forkView = await service.inspectThread({ ownerId, threadId: fork.threadId })
    assert.equal(forkView.inspection?.commitSha, view.inspection?.commitSha)
    assert.deepEqual(forkView.messages, [])
    assert.equal((await store.getThread(ownerId, fork.threadId)).parentThreadId, key.threadId)
    assert.equal((await post('Choose the harbor name', 'collaborative')).status, 202)
    do { await delay(10); view = await inspect() } while (view.busy)
    assert.equal(view.inspection?.status, 'paused')
    assert.equal(view.inspection?.pendingAuthorPrompt?.kind, 'question_set')
    assert.deepEqual((await service.dashboard(ownerId, true)).attention.map(t => [t.id, t.status, t.promptKind]), [[thread.id, 'paused', 'question_set']])
    assert.equal(view.messages.at(-1)?.body, 'Turn paused')
    const paused = view
    const pausedTrace = readTrace(paused.messages.at(-1)!.payloadJson)
    assert.equal(pausedTrace?.status, 'paused')
    saver.db.close()
    saver = SqliteSaver.fromConnString(join(root, 'checkpoints.sqlite'))
    service = createService()
    assert.deepEqual((await inspect()).messages, paused.messages)
    await assert.rejects(service.resumeTurn({ ...key, response: { kind: 'continue' } }))
    await assert.rejects(service.deleteThread(key), /unfinished Turn/)
    assert.deepEqual((await inspect()).messages, paused.messages)
    await service.resumeTurn({ ...key, checkpointId: paused.inspection!.checkpointId!, response: {
      kind: 'question_set', answers: [{ kind: 'free_text', questionId: 'name', text: 'Galewatch' }],
      delegateRemaining: false, delegateFoundationApproval: false,
    } })
    do { await delay(10); view = await inspect() } while (view.busy)
    assert.equal(view.inspection?.status, 'completed')
    assert.equal(calls, 8)
    assert.equal(readTrace(view.messages.at(-2)!.payloadJson)?.steps[0]?.title, 'Turn resumed')
    assert.notEqual(readTrace(view.messages.at(-2)!.payloadJson)?.id, pausedTrace?.id)
    assert.deepEqual(view.messages.slice(-4).map(m => m.kind), ['turn_summary', 'author_response', 'turn_summary', 'assistant_message'])
    assert.equal((await post('Continue after interruption', 'autonomous')).status, 202)
    do { await delay(10); view = await inspect() } while (view.busy)
    assert.equal(view.inspection?.status, 'interrupted')
    assert.ok(view.messages.some(m => m.kind === 'system_notice' && m.body.includes('Simulated Pi interruption')))
    const interrupted = view
    saver.db.close()
    saver = SqliteSaver.fromConnString(join(root, 'checkpoints.sqlite'))
    service = createService()
    assert.deepEqual((await inspect()).messages, interrupted.messages)
    const recovered = await connect()
    assert.deepEqual((await service.dashboard(ownerId, true)).attention.map(t => [t.id, t.status, t.promptKind]), [[thread.id, 'interrupted', null]])
    assert.equal(recovered.view.inspection?.status, 'interrupted')
    assert.equal(recovered.view.messages.filter(m => m.body === 'Continue after interruption').length, 1)
    await recovered.reader.cancel()
    await service.resumeTurn(key)
    do { await delay(10); view = await inspect() } while (view.busy)
    assert.equal(view.inspection?.status, 'completed')
    assert.equal(calls, 10)
    assert.equal(view.messages.filter(m => m.body === 'Continue after interruption').length, 1)

    const controls = await connect()
    const untilEvent = async (predicate: (event: ServiceEvent) => boolean) => {
      for (;;) {
        const frame = await readFrame(controls.reader)
        if (predicate(frame.data as ServiceEvent)) return frame.data
      }
    }
    const beforePause = view.inspection!.commitSha
    assert.equal((await post('Pause during writing', 'autonomous')).status, 202)
    const pauseSignal = await pauseWriterReady
    assert.equal((await control({ action: 'pause' })).status, 202)
    assert.equal((await inspect()).inspection?.pauseRequested, true)
    assert.equal(pauseSignal.aborted, false)
    releasePauseWriter()
    await untilEvent(event => event.type === 'author_prompt_ready' && event.prompt.kind === 'turn_pause')
    await untilEvent(event => event.type === 'turn_settled' && event.status === 'paused')
    do { await delay(10); view = await inspect() } while (view.busy)
    assert.deepEqual(view.inspection?.pendingAuthorPrompt, { kind: 'turn_pause', reason: 'requested' })
    assert.deepEqual(view.inspection?.next, ['await_author'])
    assert.equal(view.inspection?.commitSha, beforePause)
    const draft = view.inspection?.draftSha
    assert.ok(draft)
    assert.match(git(thread.worktreePath, 'show', draft + ':characters/mara.md'), /scans the quiet harbor/)
    assert.equal(git(thread.worktreePath, 'rev-parse', 'HEAD'), beforePause)
    assert.equal((await resume(view.inspection!.checkpointId!, { kind: 'continue' })).status, 202)
    await untilEvent(event => event.type === 'turn_settled' && event.status === 'completed')
    do { await delay(10); view = await inspect() } while (view.busy)
    assert.equal(view.inspection?.commitSha, draft)
    assert.equal(view.inspection?.draftSha, null)

    assert.equal((await post('Cancel during writing', 'autonomous')).status, 202)
    const cancelSignal = await cancelWriterReady
    assert.equal((await control({ action: 'cancel' })).status, 202)
    assert.equal(cancelSignal.aborted, true)
    await untilEvent(event => event.type === 'turn_settled' && event.status === 'cancelled')
    do { await delay(10); view = await inspect() } while (view.busy)
    assert.equal(view.inspection?.status, 'cancelled')
    assert.equal(view.inspection?.commitSha, draft)
    assert.equal(git(thread.worktreePath, 'rev-parse', 'HEAD'), draft)
    assert.equal(git(thread.worktreePath, 'status', '--porcelain'), '')
    const rescueRef = view.inspection?.rescueRef
    assert.match(rescueRef ?? '', /^refs\/noveltea\/rescue\//)
    assert.match(git(thread.worktreePath, 'show', rescueRef + ':characters/mara.md'), /unfinished the quiet harbor/)
    assert.equal(JSON.parse(view.messages.at(-1)!.payloadJson!).rescueRef, rescueRef)
    assert.equal(view.messages.at(-1)?.commitSha, draft)
    assert.equal((await control({ action: 'cancel' })).status, 409)
    await controls.reader.cancel()

    // An actual process death, rather than a thrown planner error, leaves the
    // Kysely delivery batch unacknowledged. Resume with a new service and saver.
    for (const crashAt of ['queued', 'drained', 'cancel'] as const) {
      const message = 'Steer after restart: ' + crashAt
      const oldText = crashAt === 'queued' ? 'scans' : crashAt === 'drained' ? 'observes' : 'surveys'
      const newText = crashAt === 'queued' ? 'observes' : crashAt === 'drained' ? 'surveys' : 'unfinished'
      const committedBefore = git(thread.worktreePath, 'rev-parse', 'HEAD')
      await crashWorker?.close()
      crashWorker = undefined
      saver.db.close()
      const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
        import assert from 'node:assert/strict'
        import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite'
        import { openSchemaConnection } from './src/db/kysely-connection.ts'
        import { StudioStore } from './src/db/studio-store.ts'
        import { KyselySteeringStore } from './src/db/steering-store.ts'
        import { StoryRepoManager } from './src/lib/story-repo.server.ts'
        import { SettingsService } from './src/lib/settings.server.ts'
        import { EmbeddedTurnService } from './src/lib/embedded-turn-service.server.ts'
        import { threadTurnResponse } from './src/lib/turn-http.server.ts'
        import { workerFixture } from './test/worker-fixture.ts'
        import { GitHosting } from './src/lib/git-hosting.server.ts'
        import { PiVault } from './src/lib/pi-credentials.server.ts'
        import { PublicationService } from './src/lib/publication.server.ts'
        import { join } from 'node:path'
        const { root, skillsDir, key, crashAt, message, oldText, newText } = JSON.parse(process.argv[1])
        const db = openSchemaConnection({ backend: 'sqlite', path: join(root, 'app.sqlite'), fileMustExist: true })
        const store = new StudioStore(db.shared)
        const settings = new SettingsService(store, async () => ({ models: ['second', 'author'].map(id => ({ provider: 'test', id, thinkingLevels: ['medium', 'high'] })), message: null }))
        const saver = SqliteSaver.fromConnString(join(root, 'checkpoints.sqlite'))
        const post = (body) => threadTurnResponse(service, key, new Request('http://localhost/turn', { method: 'POST', body: JSON.stringify(body) }))
        const tool = async (request, name, args = {}) => {
          const match = request.tools.find(candidate => candidate.name === name)
          assert.ok(match, name)
          await match.execute('scripted', args, undefined, undefined, {})
        }
        let planner = 0
        const repos = new StoryRepoManager(store, join(root, 'data'))
        const embedded = new EmbeddedTurnService(store, repos, settings, {
          skillsDir, checkpointer: saver, steeringStore: new KyselySteeringStore(db.shared),
          runtime: { async run(request) {
            if (request.role === 'planner') {
              if (planner++ === 0) {
                await tool(request, 'dispatch_units', { units: [{ objective: 'Edit after restart', skills: ['nt-narrative-composition'], review: 'trivial' }] })
              } else {
                assert.ok(request.prompt.includes(message))
                const row = (await store.listSteering(key.ownerId, key.threadId)).find(row => row.message === message)
                assert.equal(row.status, 'delivered')
                assert.ok(row.deliveryId)
                process.kill(process.pid, 'SIGKILL')
              }
            } else {
              assert.equal((await post({ action: 'steer', message })).status, 202)
              if (crashAt === 'queued') process.kill(process.pid, 'SIGKILL')
              await tool(request, 'edit', { path: '/story/characters/mara.md', oldText, newText })
              if (crashAt === 'cancel') process.kill(process.pid, 'SIGKILL')
            }
            return { tokens: 7, costUsd: 0.01 }
          } },
        })
        const worker = await workerFixture({ store, repos, turns: embedded, inspector: embedded.inspector,
          publication: new PublicationService(store, repos, embedded, new GitHosting({}, async () => { throw new Error('Unexpected Git') })),
          vault: new PiVault(db.shared, Buffer.alloc(32, 6)) })
        const service = worker.turns
        assert.equal((await post({ objective: 'Crash recovery ' + crashAt, mode: 'autonomous' })).status, 202)
        for (;;) {
          const view = await service.inspectThread(key)
          if (!view.busy) throw new Error(JSON.stringify(view.messages))
          await new Promise(resolve => setTimeout(resolve, 10))
        }
      `, JSON.stringify({ root, skillsDir, key, crashAt, message, oldText, newText })],
        { cwd: process.cwd(), encoding: 'utf8', timeout: 15_000 })
      saver = SqliteSaver.fromConnString(join(root, 'checkpoints.sqlite'))
      assert.equal(child.signal, 'SIGKILL', child.stderr + child.stdout)
      const before: import('../src/db/studio-db').ThreadSteering = (await store.listSteering(ownerId, thread.id)).find(row => row.message === message)!
      assert.equal(before.status, crashAt === 'drained' ? 'delivered' : 'pending')
      assert.equal(Boolean(before.deliveryId), crashAt === 'drained')
      let deliveries = 0
      runtime = { async run(request) {
        if (request.role === 'author') {
          assert.equal(crashAt, 'queued')
          await tool(request, 'edit', { path: '/story/characters/mara.md', oldText, newText })
        } else {
          assert.ok(request.prompt.includes(message))
          deliveries++
          const row = (await store.listSteering(ownerId, thread.id)).find(row => row.id === before.id)!
          assert.ok(row.deliveryId)
          assert.notEqual(row.deliveryId, before.deliveryId)
          await tool(request, 'complete_turn', { response: "Done." })
        }
        return { tokens: 7, costUsd: 0.01 }
      } }
      const embedded = createService()
      await embedded.recoverInterruptedThreads()
      // Startup must persist recovery before any browser inspection or resume.
      const startupMessages = await store.listMessages(ownerId, thread.id)
      assert.equal(startupMessages.at(-1)?.body, 'Turn interrupted')
      const crashTrace = readTrace(startupMessages.at(-1)!.payloadJson)
      assert.equal(crashTrace?.incompleteAfterCrash, true)
      assert.ok(crashTrace?.checkpointId)
      assert.ok(crashTrace?.steps.every(step => step.kind === 'settlement'))
      const startupSteering: import('../src/db/studio-db').ThreadSteering = (await store.listSteering(ownerId, thread.id)).find(row => row.id === before.id)!
      assert.equal(startupSteering.status, 'pending')
      assert.equal(startupSteering.deliveryId, null)
      await embedded.recoverInterruptedThreads()
      assert.deepEqual(await store.listMessages(ownerId, thread.id), startupMessages)
      crashWorker = await workerFixture({ store, repos, turns: embedded, inspector: embedded.inspector,
        publication: new PublicationService(store, repos, embedded, new GitHosting({}, async () => { throw new Error('Unexpected Git') })),
        vault: new PiVault(db.shared, Buffer.alloc(32, 6)) })
      service = crashWorker.turns
      const restored = await connect()
      assert.equal(restored.view.inspection?.status, 'interrupted')
      assert.equal(restored.view.messages.filter(m => m.id === before.id).length, 1)
      if (crashAt === 'cancel') {
        assert.equal((await control({ action: 'cancel' })).status, 202)
        do { await delay(10); view = await inspect() } while (view.busy)
        assert.equal(view.inspection?.status, 'cancelled')
        assert.equal(view.inspection?.commitSha, committedBefore)
        assert.equal(git(thread.worktreePath, 'rev-parse', 'HEAD'), committedBefore)
        await restored.reader.cancel()
        continue
      }
      assert.equal((await resume(restored.view.inspection!.checkpointId!)).status, 202)
      do { await delay(10); view = await inspect() } while (view.busy)
      assert.equal(view.inspection?.status, 'completed', JSON.stringify(view.messages))
      assert.equal(deliveries, 1)
      assert.equal(view.messages.filter(m => m.id === before.id).length, 1)
      assert.equal(JSON.parse(view.messages.find(m => m.id === before.id)!.payloadJson!).status, 'delivered')
      const after: import('../src/db/studio-db').ThreadSteering = (await store.listSteering(ownerId, thread.id)).find(row => row.id === before.id)!
      assert.equal(after.deliveryId, null)
      assert.match(git(thread.worktreePath, 'show', view.inspection!.commitSha + ':characters/mara.md'), new RegExp(newText + ' the quiet harbor'))
      await restored.reader.cancel()
    }


  } finally {
    release(); releasePauseWriter(); releaseSteeringPlanner()
    for (const reader of readers) await reader.cancel().catch(() => {})
    await crashWorker?.close()
    saver.db.close()
    await db.shared.close()
    await rm(root, { recursive: true, force: true })
  }
})

const foundation = record('creative-direction', 'harbor',
  'premise: A watchkeeper races the tide.\ncentral_conflict: The fleet cannot see the fog bank.\ngenre: Mystery\ntone: Quiet tension\nplayer_experience: Warn the fleet.\nscope: One evening on the quay.\n', 'Mara keeps watch.')
  .replace('status: draft', 'status: proposed')
  .replace('decisions: []', 'decisions:\n  - id: setting\n    statement: Set on the harbor.\n    origin: user\n    authority: user-protected\n  - id: pace\n    statement: Balanced pacing.\n    origin: agent\n    authority: delegated\n  - id: tone\n    statement: Quiet tension.\n    origin: agent\n    authority: delegated')

type Step = (request: PiRunRequest) => Promise<unknown>
const dispatch = (review = 'trivial') => (request: PiRunRequest) => tool(request, 'dispatch_units', {
  units: [{ objective: 'Revise the Story', skills: ['nt-narrative-composition'], review }],
})
const finish: Step = request => tool(request, 'complete_turn', { response: "Done." })
const pass: Step = request => tool(request, 'submit_review', { verdict: 'pass', summary: 'Works', blockers: [], suggestions: [] })

async function hitlFixture(t: import('node:test').TestContext, steps: Step[], existing = true, database?: DatabaseOptions, remote = false) {
  const root = await mkdtemp(join(tmpdir(), 'studio-hitl-'))
  const source = join(root, 'repo')
  const skillsDir = join(root, 'skills')
  await mkdir(source)
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  git(source, 'init', '-qb', 'main')
  git(source, 'config', 'user.name', 'Studio Test')
  git(source, 'config', 'user.email', 'studio@example.test')
  if (existing) {
    await mkdir(join(source, 'creative-direction'))
    await mkdir(join(source, 'characters'))
    await writeFile(join(source, 'creative-direction/harbor.md'), foundation.replace('status: proposed', 'status: approved'))
    await writeFile(join(source, 'characters/mara.md'), record('character', 'mara', 'motivation: Bring the boats home.\n', 'Mara watches the harbr.'))
  }
  git(source, 'add', '.'); git(source, 'commit', '--allow-empty', '-qm', 'Initial')
  const base = git(source, 'rev-parse', 'HEAD')
  for (const name of ACTIVE_NOVELTEA_SKILLS) {
    if (name === "nt-narrative-review") {
      await mkdir(join(skillsDir, name, "references"), { recursive: true });
      for (const procedure of ["continuity.md", "player-experience.md", "narrative-craft.md"]) {
        await writeFile(join(skillsDir, name, "references", procedure), "# " + procedure + " procedure");
      }
    }
    await mkdir(join(skillsDir, name), { recursive: true })
    await writeFile(join(skillsDir, name, 'SKILL.md'), '# ' + name)
  }
  const db = await openMigratedDatabase(database ?? { backend: 'sqlite', path: join(root, 'app.sqlite') })
  const store = new StudioStore(db.shared)
  const ownerId = 'owner'
  await store.ensureUser({ id: ownerId, email: 'owner@test.invalid', name: 'Owner', role: 'admin' })
  await store.setSettings(ownerId, [{ id: 'all', name: 'All roles', provider: 'test', modelId: 'model', thinking: 'medium', scopes: ['planner', 'author', 'reviewer'] }], {})
  const repos = new StoryRepoManager(store, join(root, 'data'))
  const story = await repos.createStory(ownerId, { title: 'Harbor', sourceKind: 'local', repoPath: source })
  const [thread] = await store.listThreads(ownerId, story.id)
  assert.ok(thread)
  const key = { ownerId, threadId: thread.id }
  const settings = new SettingsService(store, async () => ({ models: [{ provider: 'test', id: 'model', thinkingLevels: ['medium'] }], message: null }))
  const runtime: PiRuntimeProvider = { async run(request) {
    const step = steps.shift()
    assert.ok(step, 'Unexpected Pi call: ' + request.role)
    await step(request)
    return { tokens: 7, costUsd: 0.01 }
  } }
  const pool = database?.backend === 'postgres' ? new Pool(database.connection) : undefined
  const schema = pool ? (await pool.query('select current_schema() as name')).rows[0].name as string : undefined
  let saver = pool ? new PostgresSaver(pool, undefined, { schema }) : SqliteSaver.fromConnString(join(root, 'checkpoints.sqlite'))
  if (saver instanceof PostgresSaver) await saver.setup()
  const closeSaver = async () => { if (saver instanceof SqliteSaver) saver.db.close(); else await pool!.end() }
  const createService = () => new EmbeddedTurnService(store, repos, settings, { runtime, checkpointer: saver, skillsDir, steeringStore: new KyselySteeringStore(db.shared) })
  let embedded = createService()
  const hosting = new GitHosting({}, async () => { throw new Error('Unexpected Git access') })
  const vault = new PiVault(db.shared, Buffer.alloc(32, 5))
  const startWorker = () => workerFixture({ store, turns: embedded, repos, inspector: embedded.inspector,
    publication: new PublicationService(store, repos, embedded, hosting), vault })
  let worker = remote ? await startWorker() : undefined
  let service: TurnService = worker?.turns ?? embedded
  t.after(async () => { await worker?.close(); await closeSaver(); await db.shared.close(); await rm(root, { recursive: true, force: true }) })
  const request = (method: string, body?: unknown, query = '', target = key) => threadTurnResponse(service, target,
    new Request('http://localhost/turn' + query, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))
  const inspect = async (target = key) => await (await request('GET', undefined, '', target)).json() as ThreadView
  const settle = async (target = key) => {
    let view = await inspect(target)
    while (view.busy) { await delay(10); view = await inspect(target) }
    assert.notEqual(view.inspection?.status, 'interrupted', JSON.stringify(view.messages))
    return view
  }
  const snapshot = async (target = key) => {
    const signal = new AbortController().signal
    const reader = (await (worker ? worker.turns.eventResponse(target, signal) : threadEventResponse(service, target, signal))).body!.getReader()
    try { const frame = await readFrame(reader); assert.equal(frame.name, 'snapshot'); return frame.data as ThreadView }
    finally { await reader.cancel() }
  }
  return { key, base, steps, inspect, settle, snapshot, request, store, source, gitAt: git, repos, story, root,
    subscribeDashboard: (listener: () => void) => embedded.subscribeDashboard(ownerId, listener),
    activityResponse: (signal: AbortSignal) => (worker?.turns ?? embedded).dashboardEvents(ownerId, signal, true),
    fork: (checkpointId: string, title: string) => service.forkThread({ ...key, checkpointId, title }),
    lifecycle: (kind: 'repository' | 'story' | 'thread', id: string, action: 'archive' | 'restore' | 'delete', owner = key.ownerId) => service.catalogLifecycle(owner, kind, id, action),
    get inspector() { return worker?.inspector ?? embedded.inspector },
    deleteThread: (target = key) => service.deleteThread(target),
    subscribeEvents: (listener: (event: ServiceEvent) => void) => embedded.subscribeEvents(key, listener),
    checkpointIds: async (target = key) => {
      const ids: string[] = []
      for await (const tuple of saver.list({ configurable: { thread_id: JSON.stringify([target.ownerId, target.threadId]) } })) ids.push(tuple.checkpoint.id)
      return ids
    },
    pauseNextCheckpointDeletion: () => {
      let entered!: () => void, release!: () => void
      const ready = new Promise<void>(resolve => { entered = resolve })
      const gate = new Promise<void>(resolve => { release = resolve })
      const original = saver.deleteThread.bind(saver)
      saver.deleteThread = async id => {
        saver.deleteThread = original
        entered()
        await gate
        await original(id)
      }
      return { ready, release }
    },
    failNextMetadataDeletion: () => {
      const original = store.deleteThread.bind(store)
      store.deleteThread = async (...args) => { store.deleteThread = original; throw new Error('Simulated metadata deletion failure') }
    },
    failNextCheckpointDeletion: () => {
      const original = saver.deleteThread.bind(saver)
      saver.deleteThread = async id => { saver.deleteThread = original; throw new Error('Simulated saver deletion failure') }
    },
    start: async (mode: 'collaborative' | 'autonomous' = 'collaborative') => { assert.equal((await request('POST', { objective: 'Develop the harbor Story', mode })).status, 202); return settle() },
    resume: async (view: ThreadView, response: unknown) => {
      const result = await request('PATCH', { checkpointId: view.inspection!.checkpointId, response })
      assert.equal(result.status, 202, await result.text())
      return settle()
    },
    restart: async () => {
      if (!(saver instanceof SqliteSaver)) throw new Error('SQLite restart only')
      await worker?.close()
      saver.db.close()
      saver = SqliteSaver.fromConnString(join(root, 'checkpoints.sqlite'))
      embedded = createService()
      await embedded.recoverInterruptedThreads()
      worker = remote ? await startWorker() : undefined
      service = worker?.turns ?? embedded
    },
    setBudget: (budget: import('@noveltea/engine').TurnBudget) => store.setSettings(ownerId, [{ id: 'all', name: 'All roles', provider: 'test', modelId: 'model', thinking: 'medium', scopes: ['planner', 'author', 'reviewer'] }], budget),
    git: (...args: string[]) => git(thread.worktreePath, ...args),
  }
}

test('read-only conversation persists completion replies and passes prior dialogue into the next Turn', async t => {
  const first = 'Mara watches the harbor to bring the boats home.'
  const second = 'Her motive could be strengthened with a personal stake.'
  const f = await hitlFixture(t, [
    async request => {
      assert.equal(request.role, 'planner')
      assert.ok(!request.tools.some(tool => tool.name === 'write'))
      assert.match(request.prompt, /Why does Mara watch the harbor/)
      await assert.rejects(tool(request, 'complete_turn', { response: '   ' }))
      await tool(request, 'complete_turn', { response: first })
    },
    async request => {
      assert.equal(request.role, 'planner')
      assert.match(request.prompt, /Prior conversation/)
      assert.ok(request.prompt.includes(first))
      assert.match(request.prompt, /Why does Mara watch the harbor/)
      assert.match(request.prompt, /How could that motive be stronger/)
      await tool(request, 'complete_turn', { response: second })
    },
  ])
  assert.equal((await f.request('POST', { objective: 'Why does Mara watch the harbor?', mode: 'collaborative' })).status, 202)
  const one = await f.settle()
  assert.equal(one.inspection?.status, 'completed')
  assert.equal(one.inspection?.assistantResponse, first)
  assert.deepEqual(one.inspection?.plan, [])
  assert.deepEqual(one.messages.map(m => m.kind), ['author_prompt', 'turn_summary', 'assistant_message'])
  assert.equal(one.messages.at(-1)?.body, first)
  await f.restart()
  assert.deepEqual((await f.inspect()).messages, one.messages)
  assert.equal((await f.request('POST', { objective: 'How could that motive be stronger?', mode: 'collaborative' })).status, 202)
  const two = await f.settle()
  assert.equal(two.inspection?.assistantResponse, second)
  assert.deepEqual(two.messages.filter(m => m.kind === 'assistant_message').map(m => m.body), [first, second])
  assert.equal(f.git('rev-parse', 'HEAD'), f.base)
  assert.equal(f.git('status', '--porcelain'), '')
  assert.equal(f.steps.length, 0)
})

async function assertStagedReview(f: Awaited<ReturnType<typeof hitlFixture>>, view: ThreadView, path: string, expected: RegExp) {
  const inspection = view.inspection!
  const response = await f.request('GET', undefined, '?stagedDiff=' + inspection.checkpointId)
  assert.equal(response.status, 200)
  const diff = await response.json()
  assert.equal(diff.base, inspection.commitSha)
  assert.equal(diff.revision, inspection.draftSha)
  assert.match(diff.files.find((file: { path: string }) => file.path === path).patch, expected)
  const stale = await f.request('GET', undefined, '?stagedDiff=stale-checkpoint')
  assert.equal(stale.status, 409)
}

test('owner activity follows active, paused, forked, completed and cancelled Turns over worker RPC', { timeout: 30_000 }, async t => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const f = await hitlFixture(t, [async request => {
    await gate
    await tool(request, 'ask_author', { questions: [{ id: 'setting', prompt: 'Where?' }] })
  }, finish], true, undefined, true)
  const abort = new AbortController()
  const reader = (await f.activityResponse(abort.signal)).body!.getReader()
  const next = async (name: string) => {
    for (;;) { const frame = await readFrame(reader); if (frame.name === name) return frame.data }
  }
  const entry = (threadId: string, status: string) => ({ kind: 'upsert', thread: { threadId, storyId: f.story.id, status } })
  try {
    assert.deepEqual(await next('activity_snapshot'), { threads: [] })
    const started = f.start()
    assert.deepEqual(await next('activity_update'), entry(f.key.threadId, 'active'))
    release()
    const paused = await started
    assert.equal(paused.inspection?.status, 'paused')
    assert.deepEqual(await next('activity_update'), entry(f.key.threadId, 'paused'))
    const fork = await f.fork(paused.inspection!.checkpointId!, 'Alternate')
    assert.deepEqual(await next('activity_update'), entry(fork.threadId, 'paused'))
    // Reconnect sees both paused Threads without replay or polling.
    const reconnect = new AbortController()
    const snapshot = (await f.activityResponse(reconnect.signal)).body!.getReader()
    try {
      assert.equal((await readFrame(snapshot)).name, 'ready')
      const frame = await readFrame(snapshot)
      assert.equal(frame.name, 'activity_snapshot')
      assert.deepEqual(frame.data.threads.sort((a: { threadId: string }, b: { threadId: string }) => a.threadId.localeCompare(b.threadId)),
        [entry(f.key.threadId, 'paused').thread, entry(fork.threadId, 'paused').thread].sort((a, b) => a.threadId.localeCompare(b.threadId)))
    } finally { reconnect.abort(); await snapshot.cancel().catch(() => {}) }
    const done = await f.resume(paused, { kind: 'question_set', answers: [{ kind: 'free_text', questionId: 'setting', text: 'Harbor' }] })
    assert.equal(done.inspection?.status, 'completed')
    // Very short executions may coalesce before the worker's status lookup.
    let update = await next('activity_update')
    if (update.kind === 'upsert') { assert.deepEqual(update, entry(f.key.threadId, 'active')); update = await next('activity_update') }
    assert.deepEqual(update, { kind: 'remove', threadId: f.key.threadId })
    const forkKey = { ...f.key, threadId: fork.threadId }
    assert.equal((await f.request('POST', { action: 'cancel' }, '', forkKey)).status, 202)
    assert.equal((await f.settle(forkKey)).inspection?.status, 'cancelled')
    update = await next('activity_update')
    if (update.kind === 'upsert') { assert.deepEqual(update, entry(fork.threadId, 'active')); update = await next('activity_update') }
    assert.deepEqual(update, { kind: 'remove', threadId: fork.threadId })
  } finally { release(); abort.abort(); await reader.cancel().catch(() => {}) }
})

test('API/SSE Baseline discovery and selective Foundation approval survive a restart', { timeout: 30_000 }, async t => {
  const f = await hitlFixture(t, [
    request => tool(request, 'ask_author', { questions: [{ id: 'setting', prompt: 'Where?' }] }),
    request => tool(request, 'dispatch_units', { units: [{ objective: 'Draft Creative Direction', skills: ['nt-story-discovery'] }] }),
    request => tool(request, 'write', { path: 'creative-direction/harbor.md', content: foundation }),
    pass, finish,
  ], false)
  const questions = await f.start()
  assert.equal(questions.inspection?.pendingAuthorPrompt?.kind, 'question_set')
  assert.deepEqual((await f.snapshot()).inspection?.pendingAuthorPrompt, questions.inspection?.pendingAuthorPrompt)
  const staged = await f.resume(questions, { kind: 'question_set', answers: [{ kind: 'free_text', questionId: 'setting', text: 'Harbor' }] })
  assert.equal(staged.inspection?.pendingAuthorPrompt?.kind, 'foundation_approval')
  assert.ok(staged.inspection.pendingAuthorPrompt.direction?.some(field => field.label === 'Premise' && field.value === 'A watchkeeper races the tide.'))
  assert.equal(f.git('rev-parse', 'HEAD'), f.base)
  await f.restart()
  const restarted = await f.snapshot()
  assert.notEqual(restarted.traceVersion?.epoch, staged.traceVersion?.epoch)
  assert.deepEqual({ ...restarted, traceVersion: undefined }, { ...staged, traceVersion: undefined })
  await assertStagedReview(f, staged, 'creative-direction/harbor.md', /\+    statement: Balanced pacing/)
  const stale = await f.request('PATCH', { checkpointId: questions.inspection!.checkpointId, response: { kind: 'foundation_approval', decision: 'approve' } })
  assert.equal(stale.status, 409)
  const done = await f.resume(staged, { kind: 'foundation_approval', decision: 'approve', acceptedDecisionIds: ['pace'] })
  assert.equal(done.inspection?.status, 'completed')
  assert.equal(f.git('rev-list', '--count', f.base + '..HEAD'), '1')
  const content = f.git('show', 'HEAD:creative-direction/harbor.md')
  assert.match(content, /status: approved/)
  assert.match(content, /id: pace\s+statement: Balanced pacing\.\s+origin: agent\s+authority: user-protected/)
  assert.match(content, /id: tone\s+statement: Quiet tension\.\s+origin: agent\s+authority: delegated/)
  assert.match(done.messages.find(m => m.kind === 'author_response' && m.body.includes('Protect:'))!.body, /pace/)
  assert.equal(f.git('status', '--porcelain'), '')
})

test('API/SSE preserves skipped questions and explicit delegation in both Creative modes', { timeout: 30_000 }, async t => {
  for (const mode of ['collaborative', 'autonomous'] as const) await t.test(mode, async t => {
    const f = await hitlFixture(t, [
      request => tool(request, 'ask_author', { questions: [
        { id: 'setting', prompt: 'Where?' }, { id: 'tone', prompt: 'Tone?' }, { id: 'pace', prompt: 'Pace?' },
      ] }),
      async request => {
        assert.match(request.prompt, /"questionId":"setting","text":"Harbor"/)
        assert.match(request.prompt, /"kind":"delegate","questionId":"tone"/)
        assert.match(request.prompt, /"delegateRemaining":false/)
        assert.match(request.prompt, /Foundation approval required: true/)
        await tool(request, 'ask_author', { questions: [{ id: 'pace', prompt: 'Pace?' }] })
      },
      async request => {
        assert.match(request.prompt, /Foundation approval required: false/)
        await tool(request, 'dispatch_units', { units: [{ objective: 'Draft Creative Direction', skills: ['nt-story-discovery'] }] })
      },
      request => tool(request, 'write', { path: 'creative-direction/harbor.md', content: foundation }),
      pass, finish,
    ], false)
    const asked = await f.start(mode)
    const partial = await f.resume(asked, { kind: 'question_set', answers: [
      { kind: 'free_text', questionId: 'setting', text: 'Harbor' }, { kind: 'delegate', questionId: 'tone' },
    ] })
    assert.equal(partial.inspection?.pendingAuthorPrompt?.kind, 'question_set')
    const summary = partial.messages.find(m => m.kind === 'author_response')!.body
    assert.match(summary, /Where\?: Harbor/)
    assert.match(summary, /Tone\?: Delegated to Studio/)
    assert.match(summary, /Pace\?: Skipped/)
    const done = await f.resume(partial, { kind: 'question_set', delegateRemaining: true, delegateFoundationApproval: true })
    assert.equal(done.inspection?.status, 'completed')
    const last = done.messages.filter(m => m.kind === 'author_response').at(-1)!.body
    assert.match(last, /Pace\?: Delegated to Studio/)
    assert.match(last, /Delegate Foundation approval/)
    const committed = f.git('show', 'HEAD:creative-direction/harbor.md')
    assert.match(committed, /^status: approved$/m)
    assert.match(committed, /origin: agent\s+authority: delegated/)
  })
})

test('API/SSE Protected canon approval is bound to the exact draft across restart', { timeout: 30_000 }, async t => {
  for (const decision of ['approve', 'reject', 'revise'] as const) await t.test(decision, async t => {
    const f = await hitlFixture(t, [dispatch(), request => tool(request, 'edit', {
      path: 'creative-direction/harbor.md', oldText: 'Set on the harbor.', newText: 'Set in the mountains.',
    }), ...(decision === 'revise' ? [async (request: PiRunRequest) => { assert.match(request.prompt, /Keep harbor/); await finish(request) }] : [finish])])
    const staged = await f.start()
    const prompt = staged.inspection?.pendingAuthorPrompt
    assert.equal(prompt?.kind, 'protected_canon_approval')
    assert.equal(prompt.findings[0]!.decisionId, 'creative-direction.harbor#setting')
    assert.equal(prompt.findings[0]!.after?.statement, 'Set in the mountains.')
    await f.restart()
    assert.deepEqual((await f.snapshot()).inspection?.pendingAuthorPrompt, prompt)
    await assertStagedReview(f, staged, 'creative-direction/harbor.md', /\+.*Set in the mountains/)
    const wrong = await f.request('PATCH', { checkpointId: staged.inspection!.checkpointId, response: { kind: prompt.kind, decision: 'approve', draftSha: f.base } })
    assert.equal(wrong.status, 409)
    assert.deepEqual((await f.inspect()).messages, staged.messages)
    const done = await f.resume(staged, { kind: prompt.kind, decision, draftSha: prompt.draftSha, ...(decision === 'approve' ? {} : { feedback: 'Keep harbor' }) })
    assert.equal(done.inspection?.status, 'completed')
    assert.equal(f.git('rev-list', '--count', f.base + '..HEAD'), decision === 'approve' ? '1' : '0')
  })
})

test('API/SSE Validation escalation and Budget pause continue through author decisions', { timeout: 30_000 }, async t => {
  for (const decision of ['accept', 'revise', 'discard'] as const) await t.test('validation ' + decision, async t => {
    const repair: Step[] = decision === 'revise' ? [
      async request => { assert.match(request.prompt, /Correct Ivo/); await dispatch()(request) },
      request => tool(request, 'write', { path: 'characters/ivo.md', content: record('character', 'ivo', 'motivation: Keep the signal lit.\n', 'Ivo tends the lamp.') }),
    ] : []
    const f = await hitlFixture(t, [dispatch(), ...[0, 1, 2, 3].map(i => (request: PiRunRequest) =>
      tool(request, 'write', { path: 'characters/ivo.md', content: '---\ntype: character\n---\nInvalid ' + i })), ...repair, finish])
    const staged = await f.start()
    const prompt = (await f.snapshot()).inspection?.pendingAuthorPrompt
    assert.equal(prompt?.kind, 'validation_escalation')
    assert.ok(prompt.diagnostics.length)
    assert.equal(prompt.canAccept, true)
    await assertStagedReview(f, staged, 'characters/ivo.md', /\+Invalid 3/)
    const done = await f.resume(staged, { kind: prompt.kind, draftSha: prompt.draftSha, decision,
      ...(decision === 'accept' ? {} : { feedback: decision === 'revise' ? 'Correct Ivo' : 'Leave Ivo out' }) })
    assert.equal(done.inspection?.status, 'completed')
    assert.equal(f.git('rev-list', '--count', f.base + '..HEAD'), decision === 'discard' ? '0' : '1')
    if (decision === 'accept') assert.equal(done.inspection.commitSha, prompt.draftSha)
    if (decision === 'revise') assert.match(f.git('show', 'HEAD:characters/ivo.md'), /Ivo tends the lamp/)
  })
  await t.test('budget increase', async t => {
    const f = await hitlFixture(t, [dispatch(), request => tool(request, 'edit', { path: 'characters/mara.md', oldText: 'harbr', newText: 'harbor' }), finish])
    await f.setBudget({ maxModelCalls: 2 })
    const paused = await f.start()
    assert.deepEqual((await f.snapshot()).inspection?.pendingAuthorPrompt, { kind: 'turn_pause', reason: 'budget', limit: 'model_calls' })
    const wrong = await f.request('PATCH', { checkpointId: paused.inspection!.checkpointId, response: { kind: 'continue', budget: { maxModelCalls: 2 } } })
    assert.equal(wrong.status, 409)
    const done = await f.resume(paused, { kind: 'continue', budget: { maxModelCalls: 4 } })
    assert.equal(done.inspection?.status, 'completed')
    assert.equal(done.inspection?.budget.maxModelCalls, 4)
    const previousTrace = readTrace(paused.messages.at(-1)!.payloadJson)
    const resumedTrace = readTrace(done.messages.at(-2)!.payloadJson)
    assert.equal(previousTrace?.status, 'paused')
    assert.equal(resumedTrace?.status, 'completed')
    assert.notEqual(resumedTrace?.id, previousTrace?.id)
    assert.ok(resumedTrace!.usage.calls >= previousTrace!.usage.calls)
    assert.ok(done.messages.some(message => message.payloadJson === paused.messages.at(-1)!.payloadJson))
    assert.equal(f.git('rev-list', '--count', f.base + '..HEAD'), '1')
  })
})

test('API/SSE Editorial escalation supports accepting, steering, and discarding', { timeout: 30_000 }, async t => {
  for (const decision of ['accept', 'steer', 'discard'] as const) await t.test(decision, async t => {
    const edit = (oldText: string, newText: string): Step => request => tool(request, 'edit', { path: 'characters/mara.md', oldText, newText })
    const block = (round: number): Step => request => tool(request, 'submit_review', { verdict: 'revise', summary: 'Unclear motivation', blockers: ['Clarify motivation ' + round], suggestions: [] })
    const f = await hitlFixture(t, [dispatch('standard'), edit('harbr', 'draft 1'), block(1), edit('draft 1', 'draft 2'), block(2), edit('draft 2', 'draft 3'), block(3),
      ...(decision === 'steer' ? [edit('draft 3', 'harbor for her sister'), pass] : []), finish])
    const staged = await f.start()
    const prompt = (await f.snapshot()).inspection?.pendingAuthorPrompt
    assert.equal(prompt?.kind, 'editorial_escalation')
    assert.deepEqual(prompt.blockers, ['Clarify motivation 3'])
    await assertStagedReview(f, staged, 'characters/mara.md', /\+.*draft 3/)
    const done = await f.resume(staged, { kind: prompt.kind, draftSha: prompt.draftSha, decision, ...(decision === 'steer' ? { feedback: 'Clarify her sister' } : {}) })
    assert.equal(done.inspection?.status, 'completed')
    assert.equal(f.git('rev-list', '--count', f.base + '..HEAD'), decision === 'discard' ? '0' : '1')
    assert.match(f.git('show', 'HEAD:characters/mara.md'), decision === 'discard' ? /harbr/ : decision === 'steer' ? /harbor for her sister/ : /draft 3/)
  })
})

async function checkpointWorkflow(t: import('node:test').TestContext, database?: DatabaseOptions, remote = false) {
  const f = await hitlFixture(t, [
    request => tool(request, 'ask_author', { questions: [{ id: 'setting', prompt: 'Where?' }] }),
    request => tool(request, 'dispatch_units', { units: [{ objective: 'Draft Creative Direction', skills: ['nt-story-discovery'] }] }),
    request => tool(request, 'write', { path: 'creative-direction/harbor.md', content: foundation }),
    pass, finish,
  ], false, database, remote)
  const question = await f.start()
  const staged = await f.resume(question, { kind: 'question_set', answers: [{ kind: 'free_text', questionId: 'setting', text: 'Harbor' }] })
  assert.equal(staged.inspection?.pendingAuthorPrompt?.kind, 'foundation_approval')
  await assertStagedReview(f, staged, 'creative-direction/harbor.md', /Balanced pacing/)
  const done = await f.resume(staged, { kind: 'foundation_approval', decision: 'approve', acceptedDecisionIds: ['pace'] })
  const approvedSha = done.inspection!.commitSha
  const sourceBefore = f.git('show', 'HEAD:creative-direction/harbor.md')
  // Advance source beyond the completed Foundation checkpoint.
  f.steps.push(dispatch('standard'), request => tool(request, 'write', { path: 'characters/mara.md',
    content: record('character', 'mara', 'motivation: Bring the boats home.\n', 'Mara watches the harbor.') }), pass, finish)
  const advanced = await f.start()
  assert.equal(advanced.inspection?.status, 'completed')
  assert.notEqual(advanced.inspection?.commitSha, approvedSha)
  const advancedSha = f.git('rev-parse', 'HEAD')
  const history = await (await f.request('GET', undefined, '?history=1')).json() as ThreadView
  assert.ok(history.inspection!.checkpoints.some(c => c.checkpointId === staged.inspection!.checkpointId && c.draftSha === staged.inspection!.draftSha))
  assert.ok(history.inspection!.checkpoints.some(c => c.checkpointId === done.inspection!.checkpointId && c.commitSha === approvedSha))
  assert.ok(history.inspection!.checkpoints.some(c => c.parentCheckpointId))
  async function fork(view: ThreadView, title: string) {
    const result = await f.request('POST', { action: 'fork', title, checkpointId: view.inspection!.checkpointId })
    assert.equal(result.status, 201, await result.clone().text())
    const { threadId } = await result.json()
    const key = { ...f.key, threadId }
    const row = await f.store.getThread(key.ownerId, threadId)
    const snapshot = await f.snapshot(key)
    assert.equal(row.parentThreadId, f.key.threadId)
    assert.equal(row.forkedFromCheckpointId, view.inspection!.checkpointId)
    assert.equal(row.forkedFromCommitSha, view.inspection!.commitSha)
    assert.equal(f.gitAt(row.worktreePath, 'branch', '--show-current'), 'studio/' + threadId)
    assert.deepEqual(snapshot.ancestry, { parentThreadId: f.key.threadId, checkpointId: row.forkedFromCheckpointId, commitSha: row.forkedFromCommitSha })
    assert.equal(f.gitAt(row.worktreePath, 'rev-parse', 'HEAD'), view.inspection!.commitSha)
    assert.equal(snapshot.inspection?.draftSha, view.inspection!.draftSha)
    const bytes = await readFile(join(row.worktreePath, 'creative-direction/harbor.md'), 'utf8')
    assert.equal(bytes.trim(), f.git('show', (view.inspection!.draftSha ?? view.inspection!.commitSha) + ':creative-direction/harbor.md'))
    return { key, row, snapshot }
  }
  const committed = await fork(done, 'Committed fork')
  const draft = await fork(staged, 'Draft fork')
  assert.equal(draft.snapshot.inspection?.status, 'paused')
  // Both forked Threads continue independently, with the source untouched.
  f.steps.push(dispatch(), request => tool(request, 'write', { path: 'characters/mara.md',
    content: record('character', 'mara', 'motivation: Bring the boats home.\n', 'Mara watches the island.') }), finish)
  assert.equal((await f.request('POST', { objective: 'Develop the island', mode: 'collaborative' }, '', committed.key)).status, 202)
  assert.equal((await f.settle(committed.key)).inspection?.status, 'completed')
  assert.match(f.gitAt(committed.row.worktreePath, 'show', 'HEAD:characters/mara.md'), /island/)
  f.steps.push(finish)
  const approval = { kind: 'foundation_approval', decision: 'approve', acceptedDecisionIds: ['tone'] }
  const resumed = await f.request('PATCH', { checkpointId: draft.snapshot.inspection!.checkpointId, response: approval }, '', draft.key)
  assert.equal(resumed.status, 202, await resumed.text())
  const approvedDraft = await f.settle(draft.key)
  assert.equal(approvedDraft.inspection?.status, 'completed')
  assert.equal(approvedDraft.inspection?.draftSha, null)
  assert.equal(f.gitAt(draft.row.worktreePath, 'rev-parse', 'HEAD'), approvedDraft.inspection?.commitSha)
  assert.notEqual(approvedDraft.inspection?.commitSha, staged.inspection?.commitSha)
  assert.equal(f.gitAt(draft.row.worktreePath, 'status', '--porcelain'), '')
  assert.match(f.gitAt(draft.row.worktreePath, 'show', 'HEAD:creative-direction/harbor.md'), /id: tone\s+statement: Quiet tension\.\s+origin: agent\s+authority: user-protected/)
  assert.equal(f.git('rev-parse', 'HEAD'), advancedSha)
  assert.equal(f.git('show', 'HEAD:creative-direction/harbor.md'), sourceBefore)
  assert.equal(f.git('status', '--porcelain'), '')
  // The ordinary stale-response path must not silently perform a rewind.
  const rewind = { checkpointId: staged.inspection!.checkpointId, response: approval }
  assert.equal((await f.request('PATCH', rewind)).status, 409)
  f.steps.push(finish)
  const rewound = await f.request('PATCH', { ...rewind, rewind: true })
  assert.equal(rewound.status, 202, await rewound.text())
  const alternate = await f.settle()
  assert.equal(alternate.inspection?.status, 'completed')
  assert.notEqual(alternate.inspection?.commitSha, advancedSha)
  assert.match(f.git('show', 'HEAD:creative-direction/harbor.md'), /id: tone\s+statement: Quiet tension\.\s+origin: agent\s+authority: user-protected/)
  assert.equal(f.git('status', '--porcelain'), '')
  assert.equal(f.git('rev-parse', 'refs/noveltea/history/' + advancedSha), advancedSha)
  assert.equal(f.gitAt(f.source, 'rev-parse', 'HEAD'), f.base)
  assert.deepEqual((await f.snapshot()).inspection, alternate.inspection)
  assert.ok(alternate.messages.some(m => m.kind === 'system_notice' && m.body.includes('Rewind')))
  const traces = alternate.messages.filter(m => m.kind === 'turn_summary').map(m => readTrace(m.payloadJson))
  assert.ok(traces.every(Boolean))
  assert.equal(new Set(traces.map(trace => trace?.id)).size, traces.length)
  assert.deepEqual(alternate.messages.filter(m => m.kind === 'turn_summary').slice(0, -1), advanced.messages.filter(m => m.kind === 'turn_summary'))
  assert.equal(traces.at(-1)?.steps[0]?.title, 'Turn resumed')
  // Steering queued during a Work unit is delivered after a safe Pause/Resume.
  let writerReady!: () => void
  let releaseWriter!: () => void
  const writing = new Promise<void>(resolve => { writerReady = resolve })
  const release = new Promise<void>(resolve => { releaseWriter = resolve })
  t.after(releaseWriter)
  f.steps.push(dispatch(), async request => {
    await tool(request, 'edit', { path: 'characters/mara.md', oldText: 'watches', newText: 'scans' })
    writerReady()
    await release
  }, async request => {
    assert.match(request.prompt, /Keep the lamp dark/)
    await finish(request)
  })
  const forkRequest = (method: string, body?: unknown) => f.request(method, body, '', committed.key)
  assert.equal((await forkRequest('POST', { objective: 'Polish the character', mode: 'collaborative' })).status, 202)
  await writing
  assert.equal((await forkRequest('POST', { action: 'steer', message: 'Keep the lamp dark' })).status, 202)
  assert.equal((await forkRequest('POST', { action: 'pause' })).status, 202)
  releaseWriter()
  const paused = await f.settle(committed.key)
  assert.equal(paused.inspection?.pendingAuthorPrompt?.kind, 'turn_pause')
  assert.ok(paused.inspection?.draftSha)
  assert.equal((await f.snapshot(committed.key)).inspection?.status, 'paused')
  assert.equal((await forkRequest('PATCH', { checkpointId: paused.inspection!.checkpointId, response: { kind: 'continue' } })).status, 202)
  const continued = await f.settle(committed.key)
  assert.equal(continued.inspection?.status, 'completed')
  assert.equal(JSON.parse(continued.messages.find(m => m.kind === 'steering')!.payloadJson!).status, 'delivered')
  const continuedSha = continued.inspection!.commitSha
  let cancelReady!: () => void
  const cancelling = new Promise<void>(resolve => { cancelReady = resolve })
  f.steps.push(dispatch(), async request => {
    await tool(request, 'edit', { path: 'characters/mara.md', oldText: 'scans', newText: 'unfinished' })
    const aborted = new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }))
    cancelReady()
    await aborted
  })
  assert.equal((await forkRequest('POST', { objective: 'Cancelled edit', mode: 'collaborative' })).status, 202)
  await cancelling
  assert.equal((await forkRequest('POST', { action: 'cancel' })).status, 202)
  const cancelled = await f.settle(committed.key)
  assert.equal(cancelled.inspection?.status, 'cancelled')
  assert.equal(cancelled.inspection?.commitSha, continuedSha)
  assert.equal(f.gitAt(committed.row.worktreePath, 'status', '--porcelain'), '')
  assert.match(f.gitAt(committed.row.worktreePath, 'show', cancelled.inspection!.rescueRef! + ':characters/mara.md'), /unfinished/)
  assert.equal(f.git('rev-parse', 'HEAD'), alternate.inspection?.commitSha)
  assert.equal(f.steps.length, 0)
}

test('Milestone 1 API/SSE historical committed and draft forks and alternate Foundation rewind (SQLite)', { timeout: 60_000 }, t => checkpointWorkflow(t))
test('Worker RPC/SSE historical forks, Author questions, Foundation rewind, Steering, Pause and Cancel (SQLite)', { timeout: 60_000 }, t => checkpointWorkflow(t, undefined, true))

test('Worker RPC/SSE Protected canon approval survives worker restart', { timeout: 30_000 }, async t => {
  const f = await hitlFixture(t, [dispatch(), request => tool(request, 'edit', {
    path: 'creative-direction/harbor.md', oldText: 'Set on the harbor.', newText: 'Set in the mountains.',
  }), finish], true, undefined, true)
  const staged = await f.start()
  const prompt = staged.inspection?.pendingAuthorPrompt
  assert.equal(prompt?.kind, 'protected_canon_approval')
  await f.restart()
  assert.deepEqual((await f.snapshot()).inspection?.pendingAuthorPrompt, prompt)
  await assertStagedReview(f, staged, 'creative-direction/harbor.md', /\+.*Set in the mountains/)
  const done = await f.resume(staged, { kind: prompt.kind, draftSha: prompt.draftSha, decision: 'approve' })
  assert.equal(done.inspection?.status, 'completed')
  assert.equal(f.git('rev-list', '--count', f.base + '..HEAD'), '1')
  const sha = done.inspection!.commitSha
  const catalog = await f.inspector.catalog(f.key)
  assert.equal(catalog.revision, sha)
  assert.ok(catalog.records.some(r => r.id === 'creative-direction.harbor'))
  assert.match((await f.inspector.file(f.key, 'creative-direction/harbor.md', sha)).markdown, /Set in the mountains/)
  assert.equal((await f.inspector.diff(f.key, sha)).revision, sha)
  assert.equal((await f.inspector.history(f.key, sha, 0)).commits[0]?.sha, sha)
  const context = await f.inspector.context(f.key, 'creative-direction.harbor', sha)
  assert.equal(context.success, true)
  assert.ok((await f.inspector.checkpoints(f.key)).some(c => c.checkpointId === staged.inspection!.checkpointId))
  await f.store.ensureUser({ id: 'other', name: 'Other', email: 'other@test.invalid', role: 'author' })
  await assert.rejects(f.inspector.file({ ...f.key, ownerId: 'other' }, 'creative-direction/harbor.md', sha),
    error => error instanceof Response && error.status === 404)
})

const pgUrl = process.env.DATABASE_URL ?? process.env.NT_TEST_PG_URL
test('Milestone 1 API/SSE historical committed and draft forks and alternate Foundation rewind (Postgres)', { timeout: 60_000, skip: !pgUrl },
  t => withDisposablePostgres(pgUrl!, options => checkpointWorkflow(t, options)))

async function deletionWorkflow(t: import('node:test').TestContext, database?: DatabaseOptions) {
  const f = await hitlFixture(t, [dispatch('standard'),
    request => tool(request, 'edit', { path: 'characters/mara.md', oldText: 'harbr', newText: 'harbor' }), pass, finish], true, database)
  const completed = await f.start()
  assert.equal(completed.inspection?.status, 'completed')
  assert.ok(completed.inspection?.validationFeedback)
  assert.deepEqual(completed.inspection?.validationFeedback?.diagnostics, [])
  assert.equal(completed.inspection?.reviewerFeedback[0]?.verdict, 'pass')
  const row = await f.store.getThread(f.key.ownerId, f.key.threadId)
  const sha = completed.inspection!.commitSha
  const ids = await f.checkpointIds()
  assert.ok(ids.length > 1)
  const fork = await f.request('POST', { action: 'fork', title: 'Independent fork', checkpointId: completed.inspection!.checkpointId })
  assert.equal(fork.status, 201)
  const forkKey = { ...f.key, threadId: (await fork.json()).threadId as string }
  const forkBefore = await f.checkpointIds(forkKey)
  assert.ok(forkBefore.length)
  const session = (threadId: string) => join(f.root, 'data', 'pi-sessions', piSessionPathSegment(f.key.ownerId), piSessionPathSegment(threadId))
  for (const id of [f.key.threadId, forkKey.threadId]) {
    await mkdir(session(id), { recursive: true })
    await writeFile(join(session(id), 'retained.jsonl'), 'session')
  }
  await assert.rejects(f.deleteThread({ ...f.key, ownerId: 'other' }))
  assert.deepEqual(await f.checkpointIds(), ids)
  await writeFile(join(row.worktreePath, 'uncommitted.md'), 'Do not lose me')
  await assert.rejects(f.deleteThread())
  assert.deepEqual(await f.checkpointIds(), ids)
  assert.equal(await readFile(join(row.worktreePath, 'uncommitted.md'), 'utf8'), 'Do not lose me')
  await rm(join(row.worktreePath, 'uncommitted.md'))
  f.failNextCheckpointDeletion()
  await assert.rejects(f.deleteThread(), /Simulated saver deletion failure/)
  // Identity remains available for retry even after the linked worktree has gone.
  assert.equal((await f.store.getThread(f.key.ownerId, f.key.threadId)).id, row.id)
  assert.deepEqual(await f.checkpointIds(), ids)
  await assert.rejects(stat(row.worktreePath))
  f.failNextMetadataDeletion()
  const deleting = f.pauseNextCheckpointDeletion()
  const deletion = assert.rejects(f.deleteThread(), /Simulated metadata deletion failure/)
  await deleting.ready
  try {
    const start = await f.request('POST', { objective: 'Must not start', mode: 'collaborative' })
    assert.equal(start.status, 409)
    assert.match(await start.text(), /already running/)
    const forkDuringDelete = await f.request('POST', { action: 'fork', title: 'Must not fork', checkpointId: completed.inspection!.checkpointId })
    assert.equal(forkDuringDelete.status, 409)
  } finally { deleting.release() }
  await deletion
  assert.deepEqual(await f.checkpointIds(), [])
  assert.equal((await f.store.getThread(f.key.ownerId, f.key.threadId)).id, row.id)
  const deletionEvents: ServiceEvent[] = []
  const unsubscribe = await f.subscribeEvents(event => deletionEvents.push(event))
  try { await f.deleteThread(); assert.deepEqual(deletionEvents, []) } finally { unsubscribe() }
  assert.deepEqual(await f.checkpointIds(), [])
  await assert.rejects(f.store.getThread(f.key.ownerId, f.key.threadId))
  assert.deepEqual(await f.store.listMessages(f.key.ownerId, f.key.threadId), [])
  assert.deepEqual(await f.store.listSteering(f.key.ownerId, f.key.threadId), [])
  assert.equal(f.gitAt(f.source, 'rev-parse', row.branchName), sha)
  assert.equal(f.gitAt(f.source, 'rev-parse', 'HEAD'), f.base)
  assert.equal(f.gitAt(f.source, 'status', '--porcelain'), '')
  assert.deepEqual(await f.checkpointIds(forkKey), forkBefore)
  await assert.rejects(stat(session(f.key.threadId)), { code: 'ENOENT' })
  assert.equal(await readFile(join(session(forkKey.threadId), 'retained.jsonl'), 'utf8'), 'session')
  f.steps.push(dispatch(), request => tool(request, 'edit', { path: 'characters/mara.md', oldText: 'harbor', newText: 'bay' }), finish)
  assert.equal((await f.request('POST', { objective: 'Independent edit', mode: 'collaborative' }, '', forkKey)).status, 202)
  const independent = await f.settle(forkKey)
  assert.equal(independent.inspection?.status, 'completed')
  assert.notEqual(independent.inspection?.commitSha, sha)
  assert.equal(independent.ancestry?.parentThreadId, row.id)
  assert.equal(f.gitAt(f.source, 'rev-parse', row.branchName), sha)
}

test('Thread deletion removes execution checkpoints, preserves Git and fork independence, and retries partial failure (SQLite)', { timeout: 30_000 }, t => deletionWorkflow(t))
test('Thread deletion removes execution checkpoints, preserves Git and fork independence, and retries partial failure (Postgres)', { timeout: 30_000, skip: !pgUrl },
  t => withDisposablePostgres(pgUrl!, options => deletionWorkflow(t, options)))

async function catalogLifecycleWorkflow(t: import('node:test').TestContext, database?: DatabaseOptions) {
  const f = await hitlFixture(t, [dispatch(), finish], true, database)
  const { ownerId, threadId } = f.key
  const repositoryId = f.story.repositoryId
  const sibling = await f.repos.createThread(ownerId, f.story.id, 'Independent')
  await assert.rejects(f.lifecycle('repository', repositoryId, 'archive', 'other'))
  await f.lifecycle('thread', sibling.id, 'archive')
  const archived = (await f.store.getThread(ownerId, sibling.id)).archivedAt
  await f.lifecycle('repository', repositoryId, 'archive')
  assert.equal((await f.store.getThread(ownerId, threadId)).archivedAt, null)
  assert.equal((await f.store.getThread(ownerId, sibling.id)).archivedAt, archived)
  assert.equal((await f.store.navigation.resolve(ownerId, f.story.id, threadId, true))?.thread?.effectivelyArchived, true)
  assert.equal((await f.request('POST', { objective: 'No authoring', mode: 'collaborative' })).status, 409)
  await assert.rejects(f.repos.createThread(ownerId, f.story.id, 'Blocked'))
  await f.lifecycle('story', f.story.id, 'archive')
  await f.lifecycle('repository', repositoryId, 'restore')
  assert.equal((await f.store.navigation.resolve(ownerId, f.story.id, threadId, true))?.thread?.effectivelyArchived, true)
  await f.lifecycle('story', f.story.id, 'restore')
  assert.equal((await f.store.navigation.resolve(ownerId, f.story.id, threadId, true))?.thread?.effectivelyArchived, false)
  assert.equal((await f.store.navigation.resolve(ownerId, f.story.id, sibling.id, true))?.thread?.effectivelyArchived, true)
  await f.lifecycle('thread', sibling.id, 'restore')
  await writeFile(join(sibling.worktreePath, 'uncommitted.md'), 'keep me')
  await assert.rejects(f.lifecycle('repository', repositoryId, 'delete'), /uncommitted/)
  assert.equal((await f.store.getRepository(ownerId, repositoryId))?.archivedAt, null)
  assert.ok(await stat((await f.store.getThread(ownerId, threadId)).worktreePath))
  await rm(join(sibling.worktreePath, 'uncommitted.md'))
  f.failNextCheckpointDeletion()
  await assert.rejects(f.lifecycle('repository', repositoryId, 'delete'), /Simulated saver deletion failure/)
  assert.ok((await f.store.getRepository(ownerId, repositoryId))?.archivedAt)
  await f.lifecycle('repository', repositoryId, 'delete')
  assert.equal(await f.store.getRepository(ownerId, repositoryId), undefined)
  assert.deepEqual(await f.store.repositoryStories(ownerId, repositoryId), [])
  assert.equal(f.gitAt(f.source, 'rev-parse', 'HEAD'), f.base)
  assert.equal(f.gitAt(f.source, 'status', '--porcelain'), '')
  assert.equal(f.gitAt(f.source, 'rev-parse', sibling.branchName), f.base)
}

test('catalog lifecycle protects external Git, independently archived children and retryable deletion (SQLite)', { timeout: 30_000 }, t => catalogLifecycleWorkflow(t))
test('catalog lifecycle protects external Git, independently archived children and retryable deletion (Postgres)', { timeout: 30_000, skip: !pgUrl },
  t => withDisposablePostgres(pgUrl!, options => catalogLifecycleWorkflow(t, options)))

test('catalog lifecycle crosses the private worker RPC boundary', async t => {
  const f = await hitlFixture(t, [], true, undefined, true)
  await f.lifecycle('repository', f.story.repositoryId, 'archive')
  assert.equal((await f.request('POST', { objective: 'Blocked', mode: 'collaborative' })).status, 409)
  await f.lifecycle('repository', f.story.repositoryId, 'restore')
  await f.lifecycle('story', f.story.id, 'delete')
  assert.deepEqual(await f.store.repositoryStories(f.key.ownerId, f.story.repositoryId), [])
  assert.ok(await stat(f.source))
})

test('catalog lifecycle removes only the selected Studio-owned repository storage', async t => {
  const f = await hitlFixture(t, [])
  const owner = f.key.ownerId
  const managed = await f.repos.createStory(owner, { sourceKind: 'managed', title: 'Managed' })
  const [thread] = await f.store.listThreads(owner, managed.id)
  assert.ok(thread)
  const head = f.gitAt(thread.worktreePath, 'rev-parse', 'HEAD')
  await f.lifecycle('thread', thread.id, 'delete')
  assert.equal(f.gitAt(managed.repoPath, 'for-each-ref', '--format=%(refname)', 'refs/heads/' + thread.branchName), '')
  assert.equal(f.gitAt(managed.repoPath, 'rev-parse', 'refs/noveltea/history/' + head), head)
  let invalidations = 0
  const unsubscribe = f.subscribeDashboard(() => invalidations++)
  try { await f.lifecycle('repository', managed.repositoryId, 'delete') }
  finally { unsubscribe() }
  assert.ok(invalidations > 0, 'Dashboard must invalidate even when deleting an empty Repository')
  await assert.rejects(stat(managed.repoPath))
  assert.ok(await stat(f.source))
})

test('SSE abort unsubscribes during initial inspection and after opening', async () => {
  const key = { ownerId: 'owner', threadId: 'thread' }
  const snapshot: ThreadView = { messages: [], inspection: null, busy: false, defaultMode: 'collaborative' }
  let unsubscribed = 0
  let release!: (view: ThreadView) => void
  let inspecting!: () => void
  const started = new Promise<void>(resolve => { inspecting = resolve })
  const service = {
    subscribeEvents: async () => () => { unsubscribed++ },
    inspectThread: async () => { inspecting(); return new Promise<ThreadView>(resolve => { release = resolve }) },
  } as unknown as import('../src/lib/turn-service').TurnService
  const initialAbort = new AbortController()
  const pending = threadEventResponse(service, key, initialAbort.signal)
  const rejected = assert.rejects(pending, { name: 'AbortError' })
  await started
  initialAbort.abort()
  assert.equal(unsubscribed, 1)
  release(snapshot)
  await rejected
  assert.equal(unsubscribed, 1)

  const connected = new AbortController()
  const response = await threadEventResponse({ ...service, inspectThread: async () => snapshot }, key, connected.signal)
  assert.equal(response.headers.get('X-Accel-Buffering'), 'no')
  assert.match(response.headers.get('Cache-Control')!, /no-transform/)
  const reader = response.body!.getReader()
  assert.equal((await readFrame(reader)).name, 'snapshot')
  connected.abort()
  assert.equal((await reader.read()).done, true)
  assert.equal(unsubscribed, 2)
})

test('paused cancellation preserves its previous Trace and starts a distinct cancellation segment', async t => {
  const f = await hitlFixture(t, [request => tool(request, 'ask_author', { questions: [{ id: 'setting', prompt: 'Where?' }] })])
  const paused = await f.start()
  assert.equal(paused.inspection?.status, 'paused')
  await assert.rejects(f.lifecycle('repository', f.story.repositoryId, 'archive'), /unfinished Turn/)
  await assert.rejects(f.lifecycle('story', f.story.id, 'delete'), /unfinished Turn/)
  const trace = readTrace(paused.messages.at(-1)!.payloadJson)
  assert.equal(trace?.status, 'paused')
  assert.equal((await f.request('POST', { action: 'cancel' })).status, 202)
  const cancelled = await f.settle()
  assert.equal(cancelled.inspection?.status, 'cancelled')
  const last = readTrace(cancelled.messages.at(-1)!.payloadJson)
  assert.equal(last?.status, 'cancelled')
  assert.equal(last?.steps[0]?.title, 'Cancellation started')
  assert.notEqual(last?.id, trace?.id)
  assert.deepEqual(cancelled.messages.slice(0, -1), paused.messages)
  assert.deepEqual((await f.snapshot()).messages, cancelled.messages)
})

test('SSE initial inspection retries when versioned progress overlaps the snapshot', async () => {
  const key = { ownerId: 'owner', threadId: 'thread' }
  let listener!: (event: ServiceEvent) => void
  let inspections = 0
  const initial = newTrace('segment', 'start')
  const step = { ...key, type: 'node_started', node: 'author_unit' } as const
  const live = projectTrace(initial, step)
  const base: ThreadView = { messages: [], inspection: null, busy: true, defaultMode: 'collaborative', activeTrace: initial, traceVersion: { epoch: 'worker', sequence: 1 } }
  const newer: ThreadView = { ...base, activeTrace: live, traceVersion: { epoch: 'worker', sequence: 2 } }
  const service = {
    subscribeEvents: async (_key: unknown, callback: typeof listener) => { listener = callback; return () => {} },
    inspectThread: async () => {
      if (++inspections === 1) { listener({ ...step, activeTrace: live, traceVersion: newer.traceVersion }); return base }
      return newer
    },
  } as unknown as TurnService
  const response = await threadEventResponse(service, key, new AbortController().signal)
  const reader = response.body!.getReader()
  try {
    assert.equal(inspections, 2)
    const first = await readFrame(reader)
    assert.equal(first.name, 'snapshot')
    assert.deepEqual(first.data, newer)
    const next = projectTrace(live, step)
    listener({ ...step, activeTrace: next, traceVersion: { epoch: 'worker', sequence: 3 } })
    const progress = await readFrame(reader)
    assert.equal(progress.name, 'progress')
    assert.deepEqual(progress.data.activeTrace, next)
  } finally { await reader.cancel() }
})
