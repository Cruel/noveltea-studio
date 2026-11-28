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
