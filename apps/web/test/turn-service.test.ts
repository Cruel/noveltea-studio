import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite'
import { ACTIVE_NOVELTEA_SKILLS, type PiRunRequest, type PiRuntimeProvider } from '@noveltea/engine'
import { openMigratedDatabase } from '../src/db/migrations'
import { StudioStore } from '../src/db/studio-store'
import { KyselySteeringStore } from '../src/db/steering-store'
import { StoryRepoManager } from '../src/lib/story-repo.server'
import { SettingsService } from '../src/lib/settings.server'
import { EmbeddedTurnService } from '../src/lib/embedded-turn-service.server'
import { threadEventResponse, threadTurnResponse } from '../src/lib/turn-http.server'
import type { ThreadView, ServiceEvent } from '../src/lib/turn-service'

const record = (type: string, name: string, fields: string, body: string) =>
  `---\nschema: '0.1'\ntype: ${type}\nid: ${type}.${name}\ntitle: ${name}\nstatus: draft\ndecisions: []\n${fields}---\n${body}\n`
async function tool(request: PiRunRequest, name: string, args: Record<string, unknown> = {}) {
  const match = request.tools.find(candidate => candidate.name === name)
  assert.ok(match, 'Expected tool ' + name)
  return match.execute('scripted', args, undefined, undefined, {} as Parameters<typeof match.execute>[4])
}
async function readFrame(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const next = await reader.read()
  assert.equal(next.done, false)
  const frame = new TextDecoder().decode(next.value)
  const match = /^event: (\w+)\ndata: (.+)\n\n$/.exec(frame)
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
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  try {
    await mkdir(join(source, 'characters'), { recursive: true })
    await mkdir(join(source, 'creative-direction'))
    await writeFile(join(source, 'characters/mara.md'), record('character', 'mara', 'motivation: Bring the boats home.\n', 'Mara watches the harbr.'))
    await writeFile(join(source, 'creative-direction/harbor.md'), record('creative-direction', 'harbor',
      'premise: A watchkeeper races the tide.\ncentral_conflict: The fleet cannot see the fog bank.\ngenre: Adventure\ntone: Quiet tension\nplayer_experience: Warn the fleet.\nscope: One evening on the quay.\n', 'Mara keeps watch.'))
    for (const name of ACTIVE_NOVELTEA_SKILLS) {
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
    const runtime: PiRuntimeProvider = { async run(request) {
      calls++
      if (calls === 1) {
        assert.deepEqual(request.roleConfig, { model: 'test/override', thinking: 'medium' })
        assert.equal(request.remainingBudget.maxTokens, 300)
        await gate
        await tool(request, 'dispatch_units', { units: [{ objective: 'Fix typo', skills: ['nt-narrative-composition'], review: 'trivial' }] })
      } else if (calls === 2) {
        assert.deepEqual(request.roleConfig, { model: 'test/author', thinking: 'high' })
        await tool(request, 'edit', { path: '/story/characters/mara.md', oldText: 'harbr', newText: 'harbor' })
      } else if (calls === 5) {
        await tool(request, 'ask_author', { summary: 'Choose a name', questions: [
          { id: 'name', prompt: 'What is the harbor called?', allowFreeText: true },
        ] })
      } else if (calls === 7) {
        throw new Error('Simulated Pi interruption')
      } else {
        if (calls === 4) assert.equal(request.remainingBudget.maxTokens, 250)
        assert.equal(request.roleConfig.model, calls === 3 ? 'test/override' : 'test/second')
        await tool(request, 'complete_turn')
      }
      return { tokens: 7, costUsd: 0.01 }
    } }
    const settings = new SettingsService(store, async () => ({ models: ['first', 'override', 'second', 'author'].map(id => ({ provider: 'test', id, thinkingLevels: ['medium', 'high'] })), message: null }))
    const createService = () => new EmbeddedTurnService(store, repos, settings, { runtime, checkpointer: saver, skillsDir, steeringStore: new KyselySteeringStore(db.shared) })
    let service = createService()
    const connect = async () => {
      const response = await threadEventResponse(service, key, new AbortController().signal)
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
    const first = await connect()
    assert.deepEqual(first.view.messages, [])
    assert.equal((await post('Fix the harbor typo', 'collaborative')).status, 202)
    const events: ServiceEvent[] = []
    while (!events.some(event => event.type === 'node_started')) {
      events.push((await readFrame(first.reader)).data)
    }
    assert.equal((await post('Duplicate Turn', 'autonomous')).status, 409)
    await assert.rejects(service.deleteThread(key), /already running/)
    const mid = await connect()
    assert.equal(mid.view.busy, true)
    assert.equal(mid.view.inspection?.status, 'active')
    assert.deepEqual(mid.view.messages.map(m => m.body), ['Fix the harbor typo'])
    await mid.reader.cancel()
    release()
    while (!events.some(event => event.type === 'turn_settled')) {
      events.push((await readFrame(first.reader)).data)
    }
    let view = await inspect()
    while (view.busy) { await delay(10); view = await inspect() }
    assert.equal(view.inspection?.status, 'completed', JSON.stringify(view.messages))
    assert.equal(view.inspection?.mode, 'collaborative')
    assert.equal(view.inspection?.usage.tokens, 21)
    assert.deepEqual(view.messages.map(m => m.kind), ['author_prompt', 'turn_summary'])
    assert.equal(view.messages[1]?.commitSha, git(thread.worktreePath, 'rev-parse', 'HEAD'))
    assert.equal(git(thread.worktreePath, 'status', '--porcelain'), '')
    assert.equal(git(source, 'rev-parse', 'HEAD'), base)
    assert.match(await readFile(join(thread.worktreePath, 'characters/mara.md'), 'utf8'), /watches the harbor/)
    const types = events.map(e => e.type)
    for (const type of ['turn_started', 'unit_dispatched', 'draft_snapshotted', 'validation_completed', 'usage_updated', 'checkpoint_committed', 'turn_settled']) assert.ok(types.includes(type as ServiceEvent['type']), type)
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
    assert.deepEqual(view.messages.map(m => m.kind), ['author_prompt', 'turn_summary', 'author_prompt', 'turn_summary'])
    assert.equal(calls, 4)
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
    assert.equal(view.messages.at(-1)?.body, 'Turn paused')
    const paused = view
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
    assert.equal(calls, 6)
    assert.deepEqual(view.messages.slice(-3).map(m => m.kind), ['turn_summary', 'author_response', 'turn_summary'])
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
    assert.equal(recovered.view.inspection?.status, 'interrupted')
    assert.equal(recovered.view.messages.filter(m => m.body === 'Continue after interruption').length, 1)
    await recovered.reader.cancel()
    await service.resumeTurn(key)
    do { await delay(10); view = await inspect() } while (view.busy)
    assert.equal(view.inspection?.status, 'completed')
    assert.equal(calls, 8)
    assert.equal(view.messages.filter(m => m.body === 'Continue after interruption').length, 1)

  } finally {
    release()
    for (const reader of readers) await reader.cancel().catch(() => {})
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
const finish: Step = request => tool(request, 'complete_turn')
const pass: Step = request => tool(request, 'submit_review', { verdict: 'pass', summary: 'Works', blockers: [], suggestions: [] })

async function hitlFixture(t: import('node:test').TestContext, steps: Step[], existing = true) {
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
    await mkdir(join(skillsDir, name), { recursive: true })
    await writeFile(join(skillsDir, name, 'SKILL.md'), '# ' + name)
  }
  const db = await openMigratedDatabase({ backend: 'sqlite', path: join(root, 'app.sqlite') })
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
  let saver = SqliteSaver.fromConnString(join(root, 'checkpoints.sqlite'))
  const createService = () => new EmbeddedTurnService(store, repos, settings, { runtime, checkpointer: saver, skillsDir, steeringStore: new KyselySteeringStore(db.shared) })
  let service = createService()
  t.after(async () => { saver.db.close(); await db.shared.close(); await rm(root, { recursive: true, force: true }) })
  const request = (method: string, body?: unknown, query = '') => threadTurnResponse(service, key,
    new Request('http://localhost/turn' + query, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))
  const inspect = async () => await (await request('GET')).json() as ThreadView
  const settle = async () => {
    let view = await inspect()
    while (view.busy) { await delay(10); view = await inspect() }
    assert.notEqual(view.inspection?.status, 'interrupted', JSON.stringify(view.messages))
    return view
  }
  const snapshot = async () => {
    const reader = (await threadEventResponse(service, key, new AbortController().signal)).body!.getReader()
    try { const frame = await readFrame(reader); assert.equal(frame.name, 'snapshot'); return frame.data as ThreadView }
    finally { await reader.cancel() }
  }
  return { key, base, steps, inspect, settle, snapshot, request,
    start: async () => { assert.equal((await request('POST', { objective: 'Develop the harbor Story', mode: 'collaborative' })).status, 202); return settle() },
    resume: async (view: ThreadView, response: unknown) => {
      const result = await request('PATCH', { checkpointId: view.inspection!.checkpointId, response })
      assert.equal(result.status, 202, await result.text())
      return settle()
    },
    restart: () => { saver.db.close(); saver = SqliteSaver.fromConnString(join(root, 'checkpoints.sqlite')); service = createService() },
    setBudget: (budget: import('@noveltea/engine').TurnBudget) => store.setSettings(ownerId, [{ id: 'all', name: 'All roles', provider: 'test', modelId: 'model', thinking: 'medium', scopes: ['planner', 'author', 'reviewer'] }], budget),
    git: (...args: string[]) => git(thread.worktreePath, ...args),
  }
}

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
  f.restart()
  assert.deepEqual(await f.snapshot(), staged)
  const diff = await f.request('GET', undefined, '?stagedDiff=' + staged.inspection!.checkpointId)
  assert.equal(diff.status, 200)
  assert.match((await diff.json()).patch, /\+    statement: Balanced pacing/)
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
    f.restart()
    assert.deepEqual((await f.snapshot()).inspection?.pendingAuthorPrompt, prompt)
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
    const done = await f.resume(staged, { kind: prompt.kind, draftSha: prompt.draftSha, decision, ...(decision === 'steer' ? { feedback: 'Clarify her sister' } : {}) })
    assert.equal(done.inspection?.status, 'completed')
    assert.equal(f.git('rev-list', '--count', f.base + '..HEAD'), decision === 'discard' ? '0' : '1')
    assert.match(f.git('show', 'HEAD:characters/mara.md'), decision === 'discard' ? /harbr/ : decision === 'steer' ? /harbor for her sister/ : /draft 3/)
  })
})
