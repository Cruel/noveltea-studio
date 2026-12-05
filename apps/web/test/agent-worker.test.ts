import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { test } from 'node:test'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite'
import { openCurrentTestDatabase as openMigratedDatabase, openCurrentDeployment } from './current-schema-fixture'
import { StudioStore } from '../src/db/studio-store'
import { KyselySteeringStore } from '../src/db/steering-store'
import { createStudioAuth } from '../src/lib/auth.server'
import { StoryRepoManager } from '../src/lib/story-repo.server'
import { EmbeddedTurnService } from '../src/lib/embedded-turn-service.server'
import { SettingsService } from '../src/lib/settings.server'
import { GitHosting } from '../src/lib/git-hosting.server'
import { PublicationService } from '../src/lib/publication.server'
import { PiVault } from '../src/lib/pi-credentials.server'
import { StudioClientError } from '../src/lib/session.server'
import { AgentRpcClient } from '../src/lib/remote-turn-service.server'
import { addUnboundMilestone, assertNativeChronology, makePrerequisitesOnly } from './chronology-fixture'
import { workerFixture } from './worker-fixture'

const exec = promisify(execFile)
const git = async (cwd: string, ...args: string[]) => (await exec('git', args, { cwd })).stdout.trim()
const commit = async (cwd: string, subject: string) => {
  await git(cwd, 'add', '.')
  await git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@local.invalid', 'commit', '-m', subject)
  return git(cwd, 'rev-parse', 'HEAD')
}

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
    publication: new PublicationService(store, repos, turns, hosting), vault }, hosting)
  t.after(async () => {
    await worker.close(); saver.db.close(); await db.shared.close(); await rm(root, { recursive: true, force: true })
    if (previous === undefined) delete process.env.PI_OFFLINE
    else process.env.PI_OFFLINE = previous
  })
  assert.equal((await fetch(worker.url + '/health')).status, 401)
  assert.equal((await fetch(worker.url + '/health', { headers: { authorization: 'Bearer ' + worker.token } })).status, 200)
  for (const authorization of [undefined, 'Bearer wrong', 'Bearer ' + worker.token.slice(1)]) {
    for (const path of ['createStory', 'events', 'dashboard', 'dashboardEvents', 'piCredentials']) {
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
  const aliceDashboard = await worker.turns.dashboard('alice', false)
  assert.deepEqual(aliceDashboard.stories.map(s => s.id), [story.id])
  assert.deepEqual(aliceDashboard.recent.map(t => t.id), [thread.id])
  assert.deepEqual((await worker.turns.dashboard('bob', false)).stories, [])
  // Activity and Dashboard stream is owner-scoped and contains no transcript.
  const dashboardAbort = new AbortController()
  const otherAbort = new AbortController()
  const dashboardReader = (await worker.turns.dashboardEvents('alice', dashboardAbort.signal)).body!.getReader()
  const otherReader = (await worker.turns.dashboardEvents('bob', otherAbort.signal)).body!.getReader()
  try {
    // HTTP may coalesce multiple SSE frames into a single transport chunk.
    const frames = (reader: ReadableStreamDefaultReader<Uint8Array>) => {
      const decoder = new TextDecoder()
      let pending = ''
      return async () => {
        while (!pending.includes('\n\n')) {
          const chunk = await reader.read()
          assert.equal(chunk.done, false)
          pending += decoder.decode(chunk.value, { stream: true })
        }
        const end = pending.indexOf('\n\n')
        const frame = pending.slice(0, end)
        pending = pending.slice(end + 2)
        return frame
      }
    }
    const next = frames(dashboardReader), nextOther = frames(otherReader)
    assert.equal(await next(), 'event: ready\ndata: null')
    assert.equal(await nextOther(), 'event: ready\ndata: null')
    assert.equal(await next(), 'event: activity_snapshot\ndata: {"threads":[]}')
    assert.equal(await nextOther(), 'event: activity_snapshot\ndata: {"threads":[]}')
    const otherNext = nextOther().catch(() => 'closed')
    await turns.withIdleThread(key, async () => {})
    assert.equal(await next(), 'event: changed\ndata: null')
    assert.equal(await Promise.race([otherNext.then(() => 'leaked'), delay(100).then(() => 'quiet')]), 'quiet')
  } finally {
    dashboardAbort.abort(); otherAbort.abort()
    await Promise.allSettled([dashboardReader.cancel(), otherReader.cancel()])
  }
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

test('getStoryGraph maintains embedded and agent-worker RPC parity for scopes, historical revisions, owner isolation, and 404/409/413 errors', { timeout: 45_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'studio-graph-parity-'))
  const previousEnv = {
    STUDIO_DATA_DIR: process.env.STUDIO_DATA_DIR,
    STUDIO_GIT_CACHE_DIR: process.env.STUDIO_GIT_CACHE_DIR,
    STUDIO_AUTH_MODE: process.env.STUDIO_AUTH_MODE,
    DATABASE_URL: process.env.DATABASE_URL,
    NT_PI_CREDENTIAL_KEY: process.env.NT_PI_CREDENTIAL_KEY,
    NT_AGENT_RPC_URL: process.env.NT_AGENT_RPC_URL,
    NT_AGENT_RPC_TOKEN: process.env.NT_AGENT_RPC_TOKEN,
    PI_OFFLINE: process.env.PI_OFFLINE,
  }
  const repo = join(root, 'repo')
  await mkdir(repo)
  await git(repo, 'init', '-b', 'main')
  await cp(join(homedir(), 'dev/noveltea-skills/skills/nt-catalog/examples/harbor-note'), join(repo, 'story'), { recursive: true })
  const baseSha = await commit(repo, 'Harbor Note Base')

  // 1. Embedded mode through callable server function getStoryGraph
  const embeddedDataDir = join(root, 'embedded-data')
  // The real service loads the repo-root .env. Pin fixture configuration so
  // local developer/Compose settings cannot change the mode or database.
  process.env.STUDIO_DATA_DIR = embeddedDataDir
  process.env.STUDIO_GIT_CACHE_DIR = join(root, 'embedded-git')
  process.env.STUDIO_AUTH_MODE = 'local'
  process.env.DATABASE_URL = ''
  process.env.NT_PI_CREDENTIAL_KEY = ''
  delete process.env.NT_AGENT_RPC_URL
  delete process.env.NT_AGENT_RPC_TOKEN
  process.env.PI_OFFLINE = '1'
  const { readAuthorizedStoryGraph, studioServices } = await import('../src/lib/studio.server')
  const { ownerBoundary, storyGraphInput } = await import('../src/lib/studio.functions')
  const services = await studioServices()
  const localStory = await services.repos.createStory('local-admin', { title: 'Harbor Note', sourceKind: 'local', repoPath: repo, storySubdir: 'story' })
  const [localThread] = await services.store.listThreads('local-admin', localStory.id)
  assert.ok(localThread)
  const adaPath = join(localThread.worktreePath, 'story/characters/ada.md')
  await writeFile(adaPath, (await readFile(adaPath, 'utf8')).replace('title: Ada', 'title: Captain Ada'))
  const headSha = await commit(localThread.worktreePath, 'Rename Ada')

  const g = globalThis as Record<symbol, AsyncLocalStorage<unknown>>
  const eventKey = Symbol.for('tanstack-start:event-storage')
  g[eventKey] ??= new AsyncLocalStorage()
  const boundaryServer = (ownerBoundary as unknown as { options: { server: (args: { next: () => Promise<unknown> }) => Promise<unknown> } }).options.server
  const callStoryGraph = async (raw: Parameters<typeof storyGraphInput.parse>[0]) => {
    const request = new Request('http://127.0.0.1/_serverFn/getStoryGraph')
    const event: { request: Request; requestUrl: URL; responseState?: { status?: number } } = {
      request, requestUrl: new URL(request.url),
    }
    try {
      const value = await g[eventKey]!.run(event, () => boundaryServer({
        next: () => readAuthorizedStoryGraph(storyGraphInput.parse(raw), request.signal),
      })) as Awaited<ReturnType<typeof readAuthorizedStoryGraph>>
      return { ok: true as const, value, status: event.responseState?.status ?? 200 }
    } catch (error) {
      assert.ok(error instanceof Response, 'Expected thrown Response from ownerBoundary, got: ' + String(error))
      return { ok: false as const, status: error.status, responseStatus: event.responseState?.status, body: await error.json() }
    }
  }

  // 2. Agent-worker RPC mode over real HTTP workerFixture + real OAuth sessions in child process
  const workerDataDir = join(root, 'worker-data')
  await mkdir(workerDataDir, { recursive: true })
  const workerWorkspace = join(root, 'worker-git')
  const db = await openCurrentDeployment(workerDataDir, workerWorkspace)
  const saver = SqliteSaver.fromConnString(join(workerDataDir, 'checkpoints.sqlite'))
  const oauthConfig = {
    mode: 'oauth' as const,
    baseURL: 'http://127.0.0.1:3000',
    secret: 'test-secret-for-studio-0123456789-abcdef',
    providers: { github: { clientId: 'test-id', clientSecret: 'test-secret' } },
  }
  const auth = createStudioAuth(db.db, oauthConfig)
  const authCtx = await auth.$context
  const store = new StudioStore(db.shared)
  async function seedUser(name: string) {
    const created = await authCtx.internalAdapter.createUser({ name, email: name + '@example.test', emailVerified: true }, { method: 'test' })
    const session = await authCtx.internalAdapter.createSession(created.id, false)
    assert.ok(session)
    const sig = createHmac('sha256', oauthConfig.secret).update(session.token).digest('base64')
    const cookie = authCtx.authCookies.sessionToken.name + '=' + encodeURIComponent(session.token + '.' + sig)
    await store.ensureUser({ id: created.id, name, email: name + '@example.test', role: 'author' })
    return { id: created.id, cookie }
  }
  const alice = await seedUser('alice')
  const bob = await seedUser('bob')
  const hosting = new GitHosting({}, async () => { throw new Error('Unexpected Git access') })
  const repos = new StoryRepoManager(store, workerDataDir, 'local', hosting, { workspaceDir: workerWorkspace })
  const vault = new PiVault(db.shared, Buffer.alloc(32, 7))
  const turns = new EmbeddedTurnService(store, repos, new SettingsService(store, owner => vault.catalog(owner)), {
    runtime: { async run() { throw new Error('Unexpected agent invocation') } }, checkpointer: saver,
    steeringStore: new KyselySteeringStore(db.shared),
  })
  const workerStory = await repos.createStory(alice.id, { title: 'Harbor Note', sourceKind: 'local', repoPath: repo, storySubdir: 'story' })
  const [workerThread] = await store.listThreads(alice.id, workerStory.id)
  assert.ok(workerThread)
  const workerAda = join(workerThread.worktreePath, 'story/characters/ada.md')
  await writeFile(workerAda, (await readFile(workerAda, 'utf8')).replace('title: Ada', 'title: Captain Ada'))
  const workerHeadSha = await commit(workerThread.worktreePath, 'Rename Ada')

  let forcedError: StudioClientError | null = null
  const origWorkerGraph = turns.inspector.graph.bind(turns.inspector)
  t.mock.method(turns.inspector, 'graph', async (...args: Parameters<typeof origWorkerGraph>) => {
    if (forcedError) throw forcedError
    return origWorkerGraph(...args)
  })
  const worker = await workerFixture({ store, repos, turns, inspector: turns.inspector,
    publication: new PublicationService(store, repos, turns, hosting), vault }, hosting, undefined, db.verify)

  t.after(async () => {
    await worker.close(); saver.db.close(); await db.shared.close()
    await rm(root, { recursive: true, force: true })
    for (const [k, v] of Object.entries(previousEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  })

  const historicCatalog = await worker.inspector.catalog({ ownerId: alice.id, threadId: workerThread.id }, baseSha)
  assert.equal(historicCatalog.revision, baseSha)
  assert.equal(historicCatalog.records.find(r => r.id === 'character.ada')?.title, 'Ada')
  assert.deepEqual(historicCatalog.records.filter(r => r.type === 'event').map(r => [r.id, r.chronologyLayer]), [
    ['event.find-note', 0], ['event.share-note', 1],
  ])
  assert.ok(historicCatalog.routes.every(route => route.choiceOutcomes.length === 1 && route.authoredContentIds.length === 1))
  const scenePaths = ['events/share-note.md', 'characters/ada.md', 'authored-content/note-text.md']
  const workerKey = { ownerId: alice.id, threadId: workerThread.id }
  const localKey = { ownerId: 'local-admin', threadId: localThread.id }
  assert.deepEqual(await worker.inspector.scenes(workerKey, scenePaths, baseSha),
    await services.inspector.scenes(localKey, scenePaths, baseSha))
  assert.match((await worker.inspector.scenes(workerKey, ['characters/ada.md'])).scenes[0]!.markdown, /Captain Ada/)
  for (const [paths, rev, status] of [
    [['../story/characters/ada.md'], baseSha, 404],
    [['characters/ada.md'], 'f'.repeat(40), 404],
    [Array(10001).fill('characters/ada.md'), baseSha, 413],
    [Array(2000).fill('a'.repeat(600) + '.md'), baseSha, 413],
  ] as const) {
    await assert.rejects(worker.inspector.scenes(workerKey, [...paths], rev),
      (error: unknown) => error instanceof Response && error.status === status)
  }
  await assert.rejects(worker.inspector.scenes({ ...workerKey, ownerId: bob.id }, scenePaths, baseSha),
    (error: unknown) => error instanceof Response && error.status === 404)

  assert.equal((await worker.inspector.catalog({ ownerId: alice.id, threadId: workerThread.id })).revision, workerHeadSha)
  await assert.rejects(worker.inspector.catalog({ ownerId: bob.id, threadId: workerThread.id }, baseSha),
    (error: unknown) => error instanceof Response && error.status === 404)
  await assert.rejects(worker.inspector.catalog({ ownerId: alice.id, threadId: workerThread.id }, 'f'.repeat(40)),
    (error: unknown) => error instanceof Response && error.status === 404)

  // Embedded real Git checks
  const embFocused = await callStoryGraph({ threadId: localThread.id, id: 'milestone.note-decided', scope: 'focused' })
  const embRelated = await callStoryGraph({ threadId: localThread.id, id: 'milestone.note-decided', scope: 'related' })
  const embHistorical = await callStoryGraph({ threadId: localThread.id, id: 'milestone.note-decided', scope: 'related', revision: baseSha })
  assert.equal(embFocused.ok, true)
  assert.equal(embRelated.ok, true)
  assert.equal(embHistorical.ok, true)
  assert.equal(embFocused.value.revision, headSha)
  assert.ok(embRelated.value.records.length > embFocused.value.records.length)
  assert.equal(embRelated.value.records.find(r => r.id === 'character.ada')?.title, 'Captain Ada')
  assert.equal(embHistorical.value.revision, baseSha)
  assert.equal(embHistorical.value.records.find(r => r.id === 'character.ada')?.title, 'Ada')

  // RPC direct owner isolation check
  await assert.rejects(
    worker.inspector.graph({ ownerId: bob.id, threadId: workerThread.id }, { id: 'milestone.note-decided', scope: 'focused' }),
    error => error instanceof Response && error.status === 404,
  )

  // Embedded 404 (real unknown record & revision) + 409/413 parity via ownerBoundary
  const emb404Record = await callStoryGraph({ threadId: localThread.id, id: 'missing.record', scope: 'focused' })
  const emb404Rev = await callStoryGraph({ threadId: localThread.id, id: 'milestone.note-decided', scope: 'focused', revision: 'f'.repeat(40) })
  assert.equal(emb404Record.ok, false)
  assert.equal(emb404Record.status, 404)
  assert.equal(emb404Record.responseStatus, 404)
  assert.deepEqual(emb404Record.body, { error: 'Story record not found' })
  assert.equal(emb404Rev.ok, false)
  assert.equal(emb404Rev.status, 404)
  assert.equal(emb404Rev.responseStatus, 404)
  assert.deepEqual(emb404Rev.body, { error: 'Revision is not in this Thread history' })

  const origEmbGraph = services.inspector.graph.bind(services.inspector)
  const conflictMsg = 'Native Context Manifest was truncated. Switch to Focused scope or choose another record.'
  const limitMsg = 'Story relationship evidence exceeds the 2048-edge graph limit.'
  const embMock = t.mock.method(services.inspector, 'graph', async () => { throw new StudioClientError(409, conflictMsg) })
  const emb409 = await callStoryGraph({ threadId: localThread.id, id: 'milestone.note-decided', scope: 'related' })
  embMock.mock.mockImplementation(async () => { throw new StudioClientError(413, limitMsg) })
  const emb413 = await callStoryGraph({ threadId: localThread.id, id: 'milestone.note-decided', scope: 'related' })
  embMock.mock.mockImplementation(origEmbGraph)
  assert.equal(emb409.ok, false)
  assert.equal(emb409.status, 409)
  assert.equal(emb409.responseStatus, 409)
  assert.deepEqual(emb409.body, { error: conflictMsg })
  assert.equal(emb413.ok, false)
  assert.equal(emb413.status, 413)
  assert.equal(emb413.responseStatus, 413)
  assert.deepEqual(emb413.body, { error: limitMsg })

  // Run real server function boundary in a separate process configured with NT_AGENT_RPC_URL (split web -> agent-worker RPC)
  const probeScript = `
    import { AsyncLocalStorage } from 'node:async_hooks';
    import { readAuthorizedStoryGraph } from './src/lib/studio.server.ts';
    import { ownerBoundary, storyGraphInput } from './src/lib/studio.functions.ts';
    const g = globalThis;
    const eventKey = Symbol.for('tanstack-start:event-storage');
    g[eventKey] ??= new AsyncLocalStorage();
    const boundary = ownerBoundary.options.server;
    async function call(data, cookie = process.env.PROBE_ALICE_COOKIE) {
      const headers = cookie ? { cookie } : {};
      const request = new Request('http://127.0.0.1:3000/_serverFn/getStoryGraph', { headers });
      const event = { request, requestUrl: new URL(request.url) };
      try {
        const value = await g[eventKey].run(event, () => boundary({ next: () => readAuthorizedStoryGraph(storyGraphInput.parse(data), request.signal) }));
        return { ok: true, status: event.responseState?.status ?? 200, value };
      } catch (error) {
        if (!(error instanceof Response)) throw error;
        return { ok: false, status: error.status, responseStatus: event.responseState?.status, body: await error.json() };
      }
    }
    const mode = process.env.PROBE_MODE;
    const threadId = process.env.PROBE_THREAD;
    const baseSha = process.env.PROBE_BASE;
    if (mode === 'normal') {
      const out = {
        focused: await call({ threadId, id: 'milestone.note-decided', scope: 'focused' }),
        related: await call({ threadId, id: 'milestone.note-decided', scope: 'related' }),
        historical: await call({ threadId, id: 'milestone.note-decided', scope: 'related', revision: baseSha }),
        missingRecord: await call({ threadId, id: 'missing.record', scope: 'focused' }),
        missingRevision: await call({ threadId, id: 'milestone.note-decided', scope: 'focused', revision: 'f'.repeat(40) }),
        otherOwner: await call({ threadId, id: 'milestone.note-decided', scope: 'focused' }, process.env.PROBE_BOB_COOKIE),
      };
      console.log(JSON.stringify(out));
    } else {
      console.log(JSON.stringify(await call({ threadId, id: 'milestone.note-decided', scope: 'related' })));
    }
  `
  const runRpcProbe = async (mode: string) => {
    const { stdout } = await exec(process.execPath, ['--input-type=module', '--import', 'tsx', '-e', probeScript], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        STUDIO_DATA_DIR: workerDataDir,
        STUDIO_AUTH_MODE: 'oauth',
        // Split web must never inherit the worker's credential encryption key.
        NT_PI_CREDENTIAL_KEY: '',
        BETTER_AUTH_URL: oauthConfig.baseURL,
        BETTER_AUTH_SECRET: oauthConfig.secret,
        GITHUB_CLIENT_ID: oauthConfig.providers.github.clientId,
        GITHUB_CLIENT_SECRET: oauthConfig.providers.github.clientSecret,
        NT_AGENT_RPC_URL: worker.url,
        NT_AGENT_RPC_TOKEN: worker.token,
        PROBE_MODE: mode,
        PROBE_THREAD: workerThread.id,
        PROBE_BASE: baseSha,
        PROBE_ALICE_COOKIE: alice.cookie,
        PROBE_BOB_COOKIE: bob.cookie,
      },
    })
    return JSON.parse(stdout.trim())
  }

  const rpcNormal = await runRpcProbe('normal')
  assert.equal(rpcNormal.focused.ok, true)
  assert.equal(rpcNormal.related.ok, true)
  assert.equal(rpcNormal.historical.ok, true)
  assert.equal(rpcNormal.focused.value.revision, workerHeadSha)
  assert.deepEqual(rpcNormal.focused.value.records.map((r: { id: string }) => r.id), embFocused.value.records.map(r => r.id))
  assert.deepEqual(rpcNormal.related.value.records.map((r: { id: string }) => r.id), embRelated.value.records.map(r => r.id))
  assert.deepEqual(rpcNormal.focused.value.edges, embFocused.value.edges)
  assert.deepEqual(rpcNormal.related.value.edges, embRelated.value.edges)
  assert.equal(rpcNormal.historical.value.revision, baseSha)
  assert.equal(rpcNormal.historical.value.records.find((r: { id: string }) => r.id === 'character.ada')?.title, 'Ada')
  assert.equal(rpcNormal.otherOwner.ok, false)
  assert.equal(rpcNormal.otherOwner.status, 404)
  assert.equal(rpcNormal.otherOwner.responseStatus, 404)

  // Identical 404/409/413 HTTP status & author-visible message parity
  assert.deepEqual(rpcNormal.missingRecord, emb404Record)
  assert.deepEqual(rpcNormal.missingRevision, emb404Rev)

  forcedError = new StudioClientError(409, conflictMsg)
  const rpc409 = await runRpcProbe('error')
  assert.deepEqual(rpc409, emb409)

  forcedError = new StudioClientError(413, limitMsg)
  const rpc413 = await runRpcProbe('error')
  assert.deepEqual(rpc413, emb413)
  forcedError = null

  // The same native chronology contract applies on the authenticated worker
  // even when names reverse the execution order and after is empty.
  const workerRoot = join(workerThread.worktreePath, 'story')
  await makePrerequisitesOnly(workerRoot)
  const prerequisiteRevision = await commit(workerThread.worktreePath, 'Prerequisites-only chronology')
  assertNativeChronology(await worker.inspector.catalog(workerKey, prerequisiteRevision))
  await addUnboundMilestone(workerRoot)
  const partialRevision = await commit(workerThread.worktreePath, 'Partial milestone')
  assertNativeChronology(await worker.inspector.catalog(workerKey, partialRevision), true)
  await writeFile(join(workerRoot, 'authored-content/large.md'), 'x'.repeat(512 * 1024 + 1))
  await writeFile(join(workerRoot, 'authored-content/limit.md'), 'é'.repeat(256 * 1024))
  await writeFile(join(workerRoot, 'authored-content/not-markdown.txt'), 'not a scene')
  await symlink('/etc/passwd', join(workerRoot, 'authored-content/symlink.md'))
  const limitsRevision = await commit(workerThread.worktreePath, 'Scene limits')
  // Bypass the remote client guard: the worker independently enforces the cap.
  await assert.rejects(worker.rpc.call('scenes', alice.id, workerThread.id,
    Array(10001).fill('characters/ada.md'), limitsRevision),
    (error: unknown) => error instanceof Response && error.status === 413)
  for (const [paths, status] of [
    [['authored-content/large.md'], 413],
    [Array(65).fill('authored-content/limit.md'), 413],
    [['authored-content/not-markdown.txt'], 404],
    [['authored-content/symlink.md'], 404],
  ] as const) {
    await assert.rejects(worker.inspector.scenes(workerKey, [...paths], limitsRevision),
      (error: unknown) => error instanceof Response && error.status === status)
  }
})
