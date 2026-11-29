import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite'
import { openMigratedDatabase } from '../src/db/migrations'
import { StudioStore } from '../src/db/studio-store'
import { KyselySteeringStore } from '../src/db/steering-store'
import { StoryRepoManager } from '../src/lib/story-repo.server'
import { EmbeddedTurnService } from '../src/lib/embedded-turn-service.server'
import { SettingsService } from '../src/lib/settings.server'
import { GitHosting } from '../src/lib/git-hosting.server'
import { PublicationService } from '../src/lib/publication.server'
import { PiVault } from '../src/lib/pi-credentials.server'
import { AgentRpcClient } from '../src/lib/remote-turn-service.server'
import { workerFixture } from './worker-fixture'

test('Worker authenticates requests, scopes every resource, forwards SSE without polling, and keeps Pi credentials private', { timeout: 30_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'studio-worker-'))
  const db = await openMigratedDatabase({ backend: 'sqlite', path: join(root, 'app.sqlite') })
  const saver = SqliteSaver.fromConnString(join(root, 'checkpoints.sqlite'))
  const previous = process.env.PI_OFFLINE
  process.env.PI_OFFLINE = '1'
  const store = new StudioStore(db.shared)
  for (const id of ['alice', 'bob']) await store.ensureUser({ id, name: id, email: id + '@local.invalid', role: 'author' })
  const hosting = new GitHosting({}, async () => { throw new Error('Unexpected Git access') })
  const repos = new StoryRepoManager(store, root, 'oauth', hosting)
  const vault = new PiVault(db.shared, Buffer.alloc(32, 7))
  const turns = new EmbeddedTurnService(store, repos, new SettingsService(store, owner => vault.catalog(owner)), {
    runtime: { async run() { throw new Error('Unexpected agent invocation') } }, checkpointer: saver,
    steeringStore: new KyselySteeringStore(db.shared),
  })
  const worker = await workerFixture({ store, repos, turns, inspector: turns.inspector,
    publication: new PublicationService(store, repos, turns, hosting), vault })
  t.after(async () => {
    await worker.close(); saver.db.close(); await db.shared.close(); await rm(root, { recursive: true, force: true })
    if (previous === undefined) delete process.env.PI_OFFLINE
    else process.env.PI_OFFLINE = previous
  })
  assert.equal((await fetch(worker.url + '/health')).status, 401)
  assert.equal((await fetch(worker.url + '/health', { headers: { authorization: 'Bearer ' + worker.token } })).status, 200)
  for (const authorization of [undefined, 'Bearer wrong', 'Bearer ' + worker.token.slice(1)]) {
    for (const path of ['createStory', 'events', 'piCredentials']) {
      const reply = await fetch(worker.url + '/rpc/' + path, { method: 'POST',
        headers: authorization ? { authorization } : {}, body: '{}' })
      assert.equal(reply.status, 401)
    }
  }
  // A rejected service credential is a server configuration problem, not an
  // expired browser session. SSE must retry rather than stop on browser 401.
  const misconfigured = new AgentRpcClient({ url: worker.url, token: 'wrong-token' })
  await assert.rejects(misconfigured.call('modelCatalog', 'alice'), error => error instanceof Response && error.status === 503)
  assert.equal((await misconfigured.response('events', 'alice', [])).status, 503)
  const story = await worker.repos.createStory('alice', { sourceKind: 'managed', title: 'Managed' })
  const [thread] = await store.listThreads('alice', story.id)
  assert.ok(thread)
  const key = { ownerId: 'alice', threadId: thread.id }
  await assert.rejects(worker.turns.inspectThread({ ...key, ownerId: 'bob' }), error => error instanceof Response && error.status === 404)
  const forbidden = await worker.turns.eventResponse({ ...key, ownerId: 'bob' }, new AbortController().signal)
  assert.equal(forbidden.status, 404)
  // User-facing conflicts preserve actionable messages across worker RPC while
  // unexpected internal errors remain redacted.
  let resumeError: unknown
  await assert.rejects(worker.turns.resumeTurn({ ...key, checkpointId: 'cp-1' }), error => {
    resumeError = error
    return error instanceof Response && error.status === 409
  })
  assert.deepEqual(await (resumeError as Response).json(), { error: 'No resumable Turn' })

  // Observe the service seam to verify subscription lifetime and no second
  // inspection/polling after the initial snapshot.
  let subscriptions = 0
  let listener: Parameters<EmbeddedTurnService['subscribeEvents']>[1] | undefined
  const subscribe = turns.subscribeEvents.bind(turns)
  t.mock.method(turns, 'subscribeEvents', async (...[key, receive]: Parameters<EmbeddedTurnService['subscribeEvents']>) => {
    const stop = await subscribe(key, receive)
    subscriptions++
    listener = receive
    return () => { subscriptions--; listener = undefined; stop() }
  })
  const inspection = t.mock.method(turns, 'inspectThread')
  const controller = new AbortController()
  const stream = await worker.turns.eventResponse(key, controller.signal)
  assert.equal(stream.headers.get('x-accel-buffering'), 'no')
  assert.match(stream.headers.get('cache-control')!, /no-transform/)
  const reader = stream.body!.getReader()
  const decoder = new TextDecoder()
  let pending = ''
  const read = async () => {
    while (!pending.includes('\n\n')) {
      const result = await reader.read()
      assert.equal(result.done, false)
      pending += decoder.decode(result.value, { stream: true })
    }
    const end = pending.indexOf('\n\n')
    const frame = pending.slice(0, end)
    pending = pending.slice(end + 2)
    return frame
  }
  assert.match(await read(), /^event: snapshot/)
  assert.equal(subscriptions, 1)
  listener!({ ...key, type: 'thread_changed' })
  assert.match(await read(), /^event: progress\ndata: .*thread_changed/)
  await delay(100)
  assert.equal(inspection.mock.callCount(), 1)
  controller.abort()
  await reader.cancel().catch(() => {})
  for (let i = 0; i < 100 && subscriptions; i++) await delay(10)
  assert.equal(subscriptions, 0)

  const credentialRequest = (body?: unknown) => new Request('http://localhost/credentials', body ? {
    method: 'POST', body: JSON.stringify(body),
  } : {})
  const secret = 'sk-owner-worker-test'
  const saved = await worker.piCredentials('alice', credentialRequest({ action: 'save', provider: 'openai', key: secret }))
  assert.equal(saved.status, 200)
  assert.doesNotMatch(await saved.text(), new RegExp(secret))
  assert.ok((await worker.catalog('alice')).models.some(model => model.provider === 'openai'))
  assert.deepEqual((await worker.catalog('bob')).models, [])
  const bob = await worker.piCredentials('bob', credentialRequest())
  assert.deepEqual((await bob.json()).connected, [])
  assert.equal((await worker.piCredentials('bob', credentialRequest({ action: 'remove', provider: 'openai', ownerId: 'alice' }))).status, 400)
  assert.ok((await worker.catalog('alice')).models.length)
  assert.equal((await worker.piCredentials('alice', credentialRequest({ action: 'remove', provider: 'openai' }))).status, 200)
  assert.deepEqual((await worker.catalog('alice')).models, [])
})
