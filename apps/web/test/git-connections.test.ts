import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomBytes } from 'node:crypto'
import { symmetricEncrypt } from 'better-auth/crypto'
import { openCurrentTestDatabase } from './current-schema-fixture'
import { withDisposablePostgres } from '../src/db/disposable-postgres'
import type { DatabaseOptions } from '../src/db/kysely-connection'
import { GitHosting, type GitHostingProvider } from '../src/lib/git-hosting.server'
import { StudioStore } from '../src/db/studio-store'
import { GitConnectionService, type GitGrant } from '../src/lib/git-connections.server'

const key = randomBytes(32)
const grant = (accessToken: string, expiresAt: string | null = null): GitGrant => ({
  accessToken, refreshToken: 'private-refresh', scope: 'api', tokenType: 'bearer',
  accessExpiresAt: expiresAt, refreshExpiresAt: null,
})
const now = '2026-11-30T00:00:00.000Z'

async function identityTest(options: DatabaseOptions) {
  const { db, shared } = await openCurrentTestDatabase(options)
  try {
    for (const id of ['a', 'b']) await db.insertInto('users').values({ id, email: id + '@test.invalid', name: id, role: 'author', createdAt: now, updatedAt: now }).execute()
    const service = new GitConnectionService(shared, key, async () => { throw new Error('unexpected refresh') })
    const first = await service.authorizeIndependent('a', 'github', { id: '42', name: 'work' }, grant('private-access'))
    const second = await service.authorizeIndependent('a', 'github', { id: '43', name: 'personal' }, grant('private-personal'))
    assert.notEqual(first.id, second.id)
    assert.deepEqual(await service.list('b'), [])
    assert.equal((await db.selectFrom('accounts').selectAll().execute()).length, 0)
    assert.doesNotMatch(JSON.stringify(await service.list('a')), /private-|ciphertext|refreshLease/)
    assert.equal(await service.token('a', first.id), 'private-access')
    await assert.rejects(service.token('b', first.id))
    await db.insertInto('repositories').values({ id: 'repo', ownerId: 'a', sourceKind: 'remote', provider: 'github',
      remoteRepoId: '99', connectionId: first.id, bindingState: 'bound', createdAt: now, updatedAt: now }).execute()
    await service.disconnect('a', first.id)
    await assert.rejects(service.token('a', first.id))
    const disconnected = await service.list('a')
    assert.equal(disconnected.find(c => c.id === first.id)?.state, 'disconnected')
    await assert.rejects(service.authorizeIndependent('a', 'github', { id: '43', name: 'wrong' }, grant('wrong'), first.id))
    const same = await service.authorizeIndependent('a', 'github', { id: '42', name: 'renamed' }, grant('new'), first.id)
    assert.equal(same.id, first.id)
    assert.equal(await service.token('a', first.id), 'new')
    assert.equal((await db.selectFrom('repositories').select('connectionId').executeTakeFirstOrThrow()).connectionId, first.id)
    // Explicit rebind may only select the same provider and stable remote ID.
    let observed: string | undefined
    let returnedId = '98'
    const provider: GitHostingProvider = {
      kind: 'github',
      getRepository: async (token, id) => { observed = token; assert.equal(id, '99'); return { id: returnedId, fullName: 'org/repo', defaultBranch: 'main' } },
      listRepositories: async () => [], pinStoryTree: async () => { throw new Error('unexpected discovery') }, scanStoryTree: async () => { throw new Error('unexpected discovery') }, browseStoryTree: async () => { throw new Error('unexpected browsing') }, cloneURL: () => 'https://github.com/org/repo.git',
      findDraftReview: async () => null, createDraftReview: async () => { throw new Error('unexpected') },
    }
    await assert.rejects(service.rebind('a', 'repo', second.id, () => provider), /repository/i)
    assert.equal((await db.selectFrom('repositories').select('connectionId').executeTakeFirstOrThrow()).connectionId, first.id)
    returnedId = '99'
    await assert.rejects(service.rebind('b', 'repo', second.id, () => provider))
    await service.rebind('a', 'repo', second.id, () => provider)
    assert.equal(observed, 'private-personal')
    assert.equal((await db.selectFrom('repositories').select('connectionId').executeTakeFirstOrThrow()).connectionId, second.id)
    const hosting = new GitHosting({ github: provider }, async () => { throw new Error('no fallback') }, service, new StudioStore(shared))
    await assert.rejects(hosting.select('a', 'github', '99')) // Multiple identities require an explicit selection.
    assert.equal((await hosting.select('a', 'github', '99', second.id)).token, 'private-personal')
    await assert.rejects(hosting.select('b', 'github', '99', second.id))
    await service.disconnect('a', second.id)
    await assert.rejects(hosting.select('a', 'github', '99', second.id))
    assert.equal((await db.selectFrom('repositories').select('connectionId').executeTakeFirstOrThrow()).connectionId, second.id)

  } finally { await shared.close() }
}

async function refreshTest(options: DatabaseOptions) {
  const { db, shared } = await openCurrentTestDatabase(options)
  try {
    await db.insertInto('users').values({ id: 'a', email: 'a@test.invalid', name: 'a', role: 'author', createdAt: now, updatedAt: now }).execute()
    let calls = 0
    let release!: (value: GitGrant) => void
    let started!: () => void
    const waiting = new Promise<void>(resolve => { started = resolve })
    const service = new GitConnectionService(shared, key, async () => {
      calls++
      started()
      return new Promise<GitGrant>(resolve => { release = resolve })
    })
    const other = new GitConnectionService(shared, key, async () => { calls++; throw new Error('private-provider-error') })
    const connection = await service.authorizeIndependent('a', 'github', { id: '42', name: 'work' }, grant('old', new Date(0).toISOString()))
    const pending = service.token('a', connection.id)
    await waiting
    await assert.rejects(other.token('a', connection.id), /refreshing/)
    assert.equal(calls, 1)
    release(grant('rotated'))
    assert.equal(await pending, 'rotated')
    assert.equal(await other.token('a', connection.id), 'rotated')
    const wrong = new GitConnectionService(shared, randomBytes(32), async () => { throw new Error('unexpected') })
    await assert.rejects(wrong.token('a', connection.id), /decrypt/)
    await assert.rejects(wrong.disconnect('a', connection.id), /decrypt/)
    assert.equal(await service.token('a', connection.id), 'rotated')
    await service.authorizeIndependent('a', 'github', { id: '42', name: 'work' }, grant('expired', new Date(0).toISOString()), connection.id)
    await assert.rejects(other.token('a', connection.id), error => error instanceof Error && /Reauthorize/.test(error.message) && !error.message.includes('private-provider-error'))
    assert.equal((await service.get('a', connection.id)).state, 'reauthorize')
    assert.equal(calls, 2)
    await assert.rejects(service.token('a', connection.id), /Reauthorize/)
    await service.authorizeIndependent('a', 'github', { id: '42', name: 'work' }, grant('expired', new Date(0).toISOString()), connection.id)
    await db.updateTable('gitConnections').set({ refreshLeaseId: 'abandoned', refreshLeaseExpiresAt: new Date(0).toISOString() }).where('id', '=', connection.id).execute()
    await assert.rejects(other.token('a', connection.id), error => error instanceof Error && /Reauthorize/.test(error.message) && !error.message.includes('private-provider-error'))
    assert.equal(calls, 2)
    const stored = await db.selectFrom('gitConnections').selectAll().where('id', '=', connection.id).executeTakeFirstOrThrow()
    assert.equal(stored.ciphertext, null)
    assert.equal(stored.refreshLeaseId, null)
  } finally { await shared.close() }
}

import { createHmac } from 'node:crypto'
import { createStudioAuth } from '../src/lib/auth.server'
import { GitAuthorizationService, permitsLoginRemoval } from '../src/lib/git-authorization.server'
import { IndependentGitOAuth } from '../src/lib/git-oauth.server'
import { LoginAuthority } from '../src/lib/login-authority.server'
import type { AuthConfig } from '../src/lib/auth-config'
import { gitAuthorizationResponse, gitOAuthCallbackResponse } from '../src/lib/git-authorization-http.server'

async function sessionTest(options: DatabaseOptions) {
  const { db, shared } = await openCurrentTestDatabase(options)
  try {
    const config = { mode: 'oauth', baseURL: 'http://localhost:3000', secret: 'test-secret-for-studio-0123456789-abcdef',
      providers: { github: { clientId: 'login-github', clientSecret: 'login-secret' }, gitlab: { clientId: 'login-gitlab', clientSecret: 'login-secret' } }
    } satisfies AuthConfig
    const auth = createStudioAuth(db, config, permitsLoginRemoval)
    const ctx = await auth.$context
    const user = await ctx.internalAdapter.createUser({ name: 'Author', email: 'author@test.invalid', emailVerified: true }, { method: 'test' })
    const session = await ctx.internalAdapter.createSession(user.id, false)
    assert.ok(session)
    const signature = createHmac('sha256', config.secret).update(session.token).digest('base64')
    const headers = new Headers({ cookie: ctx.authCookies.sessionToken.name + '=' + encodeURIComponent(session.token + '.' + signature), origin: config.baseURL })
    assert.equal((await auth.api.getSession({ headers }))?.user.id, user.id)
    for (const provider of ['github', 'gitlab'] as const) {
      await ctx.internalAdapter.createAccount({ userId: user.id, providerId: provider, accountId: provider === 'github' ? '42' : '43' })
    }
    const accounts = await auth.api.listUserAccounts({ headers })
    const github = accounts.find(a => a.providerId === 'github')!
    const gitlab = accounts.find(a => a.providerId === 'gitlab')!
    let exchanges = 0
    let identity = 42
    const oauth = new IndependentGitOAuth(config, { github: { clientId: 'independent-gh', clientSecret: 'private-secret' }, gitlab: { clientId: 'independent-gl', clientSecret: 'private-secret' } }, async (url, init) => {
      assert.equal(init?.redirect, 'error')
      if (String(url).endsWith('/token') || String(url).endsWith('/access_token')) {
        exchanges++
        assert.ok((init?.body as URLSearchParams).get('code_verifier'))
        return Response.json({ access_token: 'private-access', refresh_token: 'private-refresh', expires_in: 3600 })
      }
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer private-access')
      return Response.json({ id: identity, login: 'work', username: 'work', state: 'active' })
    })
    const service = new GitAuthorizationService(shared, config, auth, new LoginAuthority(options), oauth, key)
    // Already authorized login identities need no second activation step.
    await ctx.internalAdapter.updateAccount(github.id, { accessToken: await symmetricEncrypt({ key: ctx.secretConfig, data: 'fixture-login-grant' }) })
    await Promise.all([service.ensureLoginConnections(user.id), service.ensureLoginConnections(user.id)])
    const initial = await service.view(user.id)
    assert.equal(initial.connections.length, 2)
    const connection = initial.connections.find(c => c.loginAccountId === github.id)!
    assert.equal(connection.state, 'connected')
    assert.equal(await service.connections.token(user.id, connection.id), 'fixture-login-grant')
    assert.equal(initial.connections.find(c => c.loginAccountId === gitlab.id)?.state, 'reauthorize')
    await service.connections.disconnect(user.id, connection.id)
    await service.ensureLoginConnections(user.id)
    assert.equal((await service.connections.get(user.id, connection.id)).state, 'disconnected')
    // Even fresh login authorization cannot silently undo a disconnect.
    await ctx.internalAdapter.updateAccount(github.id, { accessToken: await symmetricEncrypt({ key: ctx.secretConfig, data: 'fixture-new-grant' }), updatedAt: new Date(Date.now() + 1000) })
    await service.ensureLoginConnections(user.id)
    assert.equal((await service.connections.get(user.id, connection.id)).state, 'disconnected')
    assert.equal((await service.useLogin(user.id, github.id)).id, connection.id)
    assert.equal((await service.connections.get(user.id, connection.id)).state, 'connected')
    await assert.rejects(service.removeLogin(user.id, github.id, headers), /Independently authorize/)
    await assert.rejects(auth.api.unlinkAccount({ headers, body: { accountId: github.id } }))
    await db.insertInto('repositories').values({ id: 'repo', ownerId: user.id, sourceKind: 'remote', provider: 'github', remoteRepoId: '99', connectionId: connection.id, bindingState: 'bound', createdAt: now, updatedAt: now }).execute()
    const begin = async (provider: 'github' | 'gitlab', connectionId?: string) => new URL(await service.oauth.start(user.id, provider, connectionId)).searchParams.get('state')!
    const state = await begin('github', connection.id)
    await assert.rejects(service.oauth.callback('wrong-owner', 'github', state, 'code'))
    await assert.rejects(service.oauth.callback(user.id, 'gitlab', state, 'code'))
    assert.equal(exchanges, 0)
    identity = 999
    await assert.rejects(service.oauth.callback(user.id, 'github', state, 'code'))
    await assert.rejects(service.oauth.callback(user.id, 'github', state, 'code'))
    assert.equal(exchanges, 1)
    identity = 42
    const good = await begin('github', connection.id)
    const response = await gitOAuthCallbackResponse(service, user.id, new Request(config.baseURL + '/api/git-authorization/callback/github?state=' + good + '&code=private-code'), 'github')
    assert.equal(response.headers.get('location'), '/settings?section=git&gitResult=connected')
    assert.equal((await service.connections.get(user.id, connection.id)).authorizationSource, 'independent')
    await service.ensureLoginConnections(user.id)
    assert.equal(await service.connections.token(user.id, connection.id), 'private-access')
    assert.equal((await service.connections.get(user.id, connection.id)).authorizationSource, 'independent')
    assert.equal((await auth.api.listUserAccounts({ headers })).length, 2)
    await service.removeLogin(user.id, github.id, headers)
    assert.equal((await auth.api.listUserAccounts({ headers })).length, 1)
    await assert.rejects(service.removeLogin(user.id, gitlab.id, headers), /at least one/)
    assert.equal((await db.selectFrom('repositories').select('connectionId').executeTakeFirstOrThrow()).connectionId, connection.id)
    identity = 44
    const lab = await begin('gitlab')
    await service.oauth.callback(user.id, 'gitlab', lab, 'code')
    assert.equal((await auth.api.listUserAccounts({ headers })).length, 1)
    const view = await gitAuthorizationResponse(service, user.id, new Request(config.baseURL + '/api/git-authorization', { headers }))
    assert.equal(view.status, 200)
    assert.doesNotMatch(await view.text(), /private-|ciphertext|refreshLease/)
  } finally { await shared.close() }
}

const backendTests = [
  ['independent authorization preserves identity and bindings, exposes no credentials or login authority', identityTest],
  ['durable refresh claim fences concurrent, failed and expired exchanges', refreshTest],
  ['real login session and independent OAuth callback stay separate, exact and single-use', sessionTest],
] as const
const pgURL = process.env.NT_TEST_PG_URL ?? process.env.DATABASE_URL
for (const [name, run] of backendTests) {
  test(name + ' (SQLite)', () => run({ backend: 'sqlite', path: ':memory:' }))
  test(name + ' (Postgres)', { skip: !pgURL }, () => withDisposablePostgres(pgURL!, run))
}
