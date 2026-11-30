import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomBytes } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { createPiRuntimeProvider, isOwnerPiAuth } from '@noveltea/engine'
import { openCurrentTestDatabase as openMigratedDatabase } from './current-schema-fixture'
import { StudioStore } from '../src/db/studio-store'
import { withDisposablePostgres } from '../src/db/disposable-postgres'
import type { DatabaseOptions } from '../src/db/kysely-connection'
import { PiVault } from '../src/lib/pi-credentials.server'
import { encryptionKey, seal, unseal } from '../src/lib/pi-credential-store.server'

const key = randomBytes(32)
const credential = { type: 'api_key' as const, key: 'private-test-credential' }
test('vault encryption is authenticated against both owner and provider', () => {
  assert.deepEqual(encryptionKey({ NT_PI_CREDENTIAL_KEY: key.toString('base64') }), key)
  for (const value of ['', 'abc', key.toString('base64').trimEnd() + ' ']) assert.throws(() => encryptionKey({ NT_PI_CREDENTIAL_KEY: value }))
  const ciphertext = seal('a', 'openai', credential, key)
  assert.ok(!ciphertext.includes(credential.key))
  assert.deepEqual(unseal('a', 'openai', ciphertext, key), credential)
  assert.throws(() => unseal('b', 'openai', ciphertext, key))
  assert.throws(() => unseal('a', 'anthropic', ciphertext, key))
  assert.throws(() => unseal('a', 'openai', ciphertext + '!', key))
})

async function exercise(options: DatabaseOptions) {
  const { shared } = await openMigratedDatabase(options)
  try {
    const store = new StudioStore(shared)
    for (const id of ['a', 'b']) await store.ensureUser({ id, email: id + '@example.com', name: id, role: 'author' })
    const vault = new PiVault(shared, key)
    const a = vault.credentials('a'), b = vault.credentials('b')
    await a.modify('openai', async () => credential)
    assert.deepEqual(await a.read('openai'), credential)
    assert.equal(await b.read('openai'), undefined)
    assert.deepEqual(await b.list(), [])
    await b.delete('openai')
    assert.deepEqual(await a.read('openai'), credential)
    let release!: () => void, started!: () => void
    const barrier = new Promise<void>(resolve => { release = resolve })
    const ready = new Promise<void>(resolve => { started = resolve })
    const stale = a.modify('openai', async () => { started(); await barrier; return { ...credential, key: 'stale' } })
    await ready
    await new PiVault(shared, key).credentials('a').modify('openai', async () => ({ ...credential, key: 'new' }))
    release()
    await assert.rejects(stale, /concurrent/i)
    assert.equal((await a.read('openai') as typeof credential).key, 'new')
    await a.delete('openai')
    assert.deepEqual(await a.list(), [])
  } finally { await shared.close() }
}
test('SQLite owner isolation and optimistic credential revision', () => exercise({ backend: 'sqlite', path: ':memory:' }))
const url = process.env.NT_TEST_PG_URL ?? process.env.DATABASE_URL
test('Postgres owner isolation and optimistic credential revision', { skip: !url }, () => withDisposablePostgres(url!, exercise))

import { piCredentialsResponse } from '../src/lib/pi-credentials-http.server'
import { deviceOnlySelection, PiDeviceLogins } from '../src/lib/pi-device-login.server'
import { withOpenAiOAuth401Retry } from '../src/lib/pi-oauth-fetch'
import type { OAuthAuth } from '@earendil-works/pi-ai'
import { InMemoryCredentialStore } from '@earendil-works/pi-ai'
import { setTimeout as delay } from 'node:timers/promises'

const fakeJwt = (mark: string) => 'header.' + Buffer.from(JSON.stringify({
  'https://api.openai.com/auth': { chatgpt_account_id: 'account' }, mark,
})).toString('base64url') + '.signature'

async function fixture() {
  const { shared } = await openMigratedDatabase({ backend: 'sqlite', path: ':memory:' })
  const store = new StudioStore(shared)
  for (const id of ['a', 'b']) await store.ensureUser({ id, email: id + '@example.test', name: id, role: 'author' })
  return { shared, vault: new PiVault(shared, key) }
}

function request(action?: unknown) {
  return new Request('http://localhost/api/pi-credentials', action ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(action),
  } : {})
}

const streamResponse = () => new Response('data: ' + JSON.stringify({
  type: 'response.completed', response: { id: 'test-response', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
}) + '\n\n', { headers: { 'Content-Type': 'text/event-stream' } })

test('owner runtime registers all auth guards with a single offline SDK refresh', async t => {
  const { shared, vault } = await fixture()
  t.after(() => shared.close())
  const refresh = ModelRuntime.prototype.refresh
  const calls: Array<Parameters<typeof refresh>[0]> = []
  t.mock.method(ModelRuntime.prototype, 'refresh', function (this: ModelRuntime, options: Parameters<typeof refresh>[0]) {
    calls.push(options)
    return refresh.call(this, options)
  })
  const runtime = await vault.runtime('a')
  assert.ok(runtime.getProviders().length > 1)
  assert.deepEqual(calls, [{ allowNetwork: false }])
  assert.equal(await runtime.getAuth('openai'), undefined)
  assert.equal(await vault.runtime('a'), runtime)
  assert.equal(calls.length, 1)
  await runtime.refresh({ allowNetwork: false, providers: ['openai'] })
  assert.equal(calls.length, 2)
})

test('credential endpoint CRUD, live SDK API-key test, cache invalidation and owner-only catalog', async t => {
  const { shared, vault } = await fixture()
  t.after(() => shared.close())
  const prev = process.env.OPENAI_API_KEY, offline = process.env.PI_OFFLINE
  process.env.OPENAI_API_KEY = 'ambient-host-key'
  process.env.PI_OFFLINE = '1'
  t.after(() => {
    if (prev === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = prev
    if (offline === undefined) delete process.env.PI_OFFLINE; else process.env.PI_OFFLINE = offline
  })
  const original = await vault.runtime('a')
  assert.equal(await original.getAuth('openai'), undefined)
  assert.deepEqual((await vault.catalog('a')).models, [])
  const send = t.mock.method(globalThis, 'fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get('authorization')
    assert.equal(auth, 'Bearer sk-owner-test')
    return streamResponse()
  })
  const save = await piCredentialsResponse(vault, 'a', request({ action: 'save', provider: 'openai', key: 'sk-owner-test' }))
  assert.equal(save.status, 200)
  assert.doesNotMatch(await save.text(), /sk-owner-test/)
  const runtime = await vault.runtime('a')
  assert.notEqual(runtime, original)
  assert.equal(await vault.runtime('a'), runtime)
  assert.ok((await vault.catalog('a')).models.some(m => m.provider === 'openai' && m.thinkingLevels.length > 0))
  assert.deepEqual((await vault.catalog('b')).models, [])
  assert.equal(await (await vault.runtime('b')).getAuth('openai'), undefined)
  const dir = await mkdtemp(join(tmpdir(), 'studio-pi-isolation-'))
  const priorAgentDir = process.env.PI_CODING_AGENT_DIR
  try {
    const host = join(dir, 'host-agent')
    await mkdir(host)
    await writeFile(join(host, 'auth.json'), JSON.stringify({ openai: { type: 'api_key', key: 'sk-host-file' } }))
    process.env.PI_CODING_AGENT_DIR = host
    const provider = createPiRuntimeProvider({ sessionsDir: join(dir, 'sessions'), suppressAmbientHostCredentials: true,
      modelRuntime: owner => vault.runtime(owner) })
    const model = (await vault.catalog('a')).models.find(m => m.provider === 'openai')!
    await assert.rejects(provider.run({ ownerId: 'b', threadId: 'thread-b', role: 'planner', roleConfig: { model: 'openai/' + model.id },
      sessionId: 'session-b', prompt: 'test', skills: [], tools: [], extensions: [], signal: new AbortController().signal, remainingBudget: {} }),
      /No usable Pi credential/)
  } finally {
    if (priorAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = priorAgentDir
    await rm(dir, { recursive: true, force: true })
  }
  assert.equal((await piCredentialsResponse(vault, 'b', request({ action: 'test', provider: 'openai' }))).status, 409)
  assert.equal(send.mock.callCount(), 0)
  assert.equal((await piCredentialsResponse(vault, 'a', request({ action: 'test', provider: 'openai' }))).status, 200)
  assert.equal(send.mock.callCount(), 1)
  send.mock.mockImplementation(async () => Response.json({ error: { message: 'provider echoed sk-owner-test', type: 'invalid_request_error' } }, { status: 401 }))
  const failed = await piCredentialsResponse(vault, 'a', request({ action: 'test', provider: 'openai' }))
  assert.equal(failed.status, 409)
  assert.doesNotMatch(await failed.text(), /sk-owner-test|provider echoed/)
  assert.equal((await piCredentialsResponse(vault, 'b', request({ action: 'remove', provider: 'openai' }))).status, 200)
  assert.equal(await vault.runtime('a'), runtime)
  assert.equal((await piCredentialsResponse(vault, 'b', request({ action: 'save', provider: 'openai', key: 'bad', ownerId: 'a' }))).status, 400)
  assert.equal((await piCredentialsResponse(vault, 'a', request({ action: 'save', provider: 'openai', key: 'sk-rotated' }))).status, 200)
  assert.notEqual(await vault.runtime('a'), runtime)
  assert.equal((await vault.credentials('a').read('openai'))?.type, 'api_key')
  assert.equal((await piCredentialsResponse(vault, 'a', request({ action: 'remove', provider: 'openai' }))).status, 200)
  assert.deepEqual((await vault.catalog('a')).models, [])
})

test('Codex device-code SDK flow persists only to the initiating owner and never exposes tokens', async t => {
  const { shared, vault } = await fixture()
  t.after(() => shared.close())
  const access = fakeJwt('login')
  let release!: () => void
  const waitForAuthor = new Promise<void>(resolve => { release = resolve })
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.endsWith('/deviceauth/usercode')) return Response.json({ device_auth_id: 'private-device-id', user_code: 'ABCD-EFGH', interval: 0 })
    if (url.endsWith('/deviceauth/token')) { await waitForAuthor; return Response.json({ authorization_code: 'private-code', code_verifier: 'private-verifier' }) }
    if (url.endsWith('/oauth/token')) return Response.json({ access_token: access, refresh_token: 'private-refresh', expires_in: 3600 })
    throw new Error('Unexpected network request')
  })
  const response = await piCredentialsResponse(vault, 'a', request({ action: 'connect', provider: 'openai-codex' }))
  assert.equal(response.status, 200)
  try {
    for (let i = 0; i < 100 && vault.logins.view('a')?.status !== 'pending'; i++) await delay(20)
    const pending = await (await piCredentialsResponse(vault, 'a', request())).text()
    assert.match(pending, /ABCD-EFGH/)
    assert.doesNotMatch(pending, /private-device-id|private-code|private-verifier/)
    assert.equal(vault.logins.view('b'), null)
    assert.equal((await piCredentialsResponse(vault, 'b', request({ action: 'cancel' }))).status, 200)
  } finally { release() }
  for (let i = 0; i < 100 && vault.logins.view('a')?.status !== 'connected'; i++) await delay(20)
  assert.equal(vault.logins.view('a')?.status, 'connected')
  const connected = await (await piCredentialsResponse(vault, 'a', request())).text()
  assert.doesNotMatch(connected, /private-refresh|private-code|private-verifier|ABCD-EFGH/)
  assert.ok(!connected.includes(access))
  assert.equal((await vault.credentials('a').read('openai-codex'))?.type, 'oauth')
  assert.deepEqual(await vault.credentials('b').list(), [])
  assert.equal((await piCredentialsResponse(vault, 'a', request({ action: 'remove', provider: 'openai-codex' }))).status, 200)
  assert.deepEqual(await vault.credentials('a').list(), [])
  assert.equal(vault.logins.view('a'), null)
})

test('device login rejects browser callback prompts and never persists unexpected login output', async () => {
  assert.throws(() => deviceOnlySelection('openai-codex', { type: 'manual_code', message: 'Paste localhost callback' }))
  assert.throws(() => deviceOnlySelection('openai-codex', { type: 'select', message: 'Choose', options: [{ id: 'browser', label: 'Browser' }] }))
  const credentials = new InMemoryCredentialStore()
  const logins = new PiDeviceLogins()
  const auth: OAuthAuth = {
    name: 'Unexpected callback',
    async login(interaction) {
      interaction.notify({ type: 'auth_url', url: 'http://localhost:1455/auth/callback' })
      return { type: 'oauth', access: 'secret', refresh: 'secret', expires: Date.now() + 3600000 }
    },
    async refresh(c) { return c }, async toAuth(c) { return { apiKey: c.access } },
  }
  logins.start('a', 'openai-codex', auth, credentials)
  await delay(0)
  assert.equal(logins.view('a')?.status, 'failed')
  assert.deepEqual(await credentials.list(), [])
})

for (const provider of ['openai', 'openai-codex']) test(provider + ' SDK request refreshes owner OAuth token exactly once after 401', async t => {
  const { shared, vault } = await fixture()
  t.after(() => shared.close())
  const access = provider === 'openai' ? 'old-direct-token' : fakeJwt('old')
  const rotated = provider === 'openai' ? 'new-direct-token' : fakeJwt('new')
  const credentials = vault.credentials('a')
  await credentials.modify(provider, async () => ({ type: 'oauth', access, refresh: 'old-refresh', expires: Date.now() + 3600000, clientId: 'test-client' }))
  const seen: string[] = []
  let refreshes = 0
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.origin === 'https://auth.openai.com') {
      refreshes++
      assert.match(String(init?.body), /refresh_token=old-refresh/)
      return Response.json({ access_token: rotated, refresh_token: 'new-refresh', expires_in: 3600, scope: 'chatgpt.tokens.use.direct' })
    }
    assert.ok(['https://api.openai.com', 'https://chatgpt.com'].includes(url.origin))
    const token = new Headers(init?.headers).get('authorization') ?? ''
    seen.push(token)
    return token === 'Bearer ' + access ? Response.json({ error: { message: 'expired' } }, { status: 401 }) : streamResponse()
  })
  const runtime = await vault.runtime('a')
  const model = (await runtime.getAvailable(provider))[0]!
  assert.ok(model)
  const result = await runtime.completeSimple(model, { messages: [{ role: 'user', content: 'OK', timestamp: Date.now() }] }, { maxTokens: 16, signal: AbortSignal.timeout(10000) })
  assert.equal(result.stopReason, 'stop', result.errorMessage)
  assert.deepEqual(seen, ['Bearer ' + access, 'Bearer ' + rotated])
  assert.equal(refreshes, 1)
  const persisted = await credentials.read(provider)
  assert.equal(persisted?.type === 'oauth' && persisted.refresh, 'new-refresh')
  assert.notEqual(await vault.runtime('a'), runtime)
  assert.deepEqual(await vault.credentials('b').list(), [])
})

test('401 retry only replays a trusted OpenAI request and never retries twice', async () => {
  let requests = 0, refreshes = 0
  const send = withOpenAiOAuth401Retry(async () => { requests++; return new Response(null, { status: 401 }) },
    async () => { refreshes++; return 'rotated' })
  const init = { method: 'POST', headers: { authorization: 'Bearer old' }, body: new Uint8Array([1, 2]) }
  assert.equal((await send('https://chatgpt.com/backend-api/codex/responses', init)).status, 401)
  assert.deepEqual([requests, refreshes], [2, 1])
  await send('https://untrusted.example', init)
  assert.deepEqual([requests, refreshes], [3, 1])
})

test('header-only subscription auth is usable only when resolved from an owner credential', () => {
  const auth = { headers: { Authorization: 'Bearer private-test' } }
  assert.ok(isOwnerPiAuth({ source: 'OAuth', auth }))
  assert.ok(!isOwnerPiAuth({ source: 'KIMI_API_KEY', auth }))
  assert.ok(!isOwnerPiAuth({ source: 'OAuth', auth: { headers: { 'content-type': 'application/json' } } }))
})

test('direct device-code flow rejects late completion after cancellation', async () => {
  const credentials = new InMemoryCredentialStore()
  const logins = new PiDeviceLogins()
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  const auth: OAuthAuth = {
    name: 'Direct device flow',
    async login(interaction) {
      interaction.notify({ type: 'device_code', verificationUri: 'https://example.test/device', userCode: 'ABCD', intervalSeconds: 1, expiresInSeconds: 60 })
      await pending
      return { type: 'oauth', access: 'secret', refresh: 'secret', expires: Date.now() + 3600000 }
    },
    async refresh(c) { return c }, async toAuth(c) { return { apiKey: c.access } },
  }
  logins.start('a', 'kimi-coding', auth, credentials)
  assert.equal(logins.view('a')?.status, 'pending')
  assert.equal(logins.view('b'), null)
  logins.cancel('a')
  finish()
  await delay(0)
  assert.equal(logins.view('a'), null)
  assert.deepEqual(await credentials.list(), [])
})
