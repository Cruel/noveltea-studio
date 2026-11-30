test('trusted IP header isolates Better Auth rate-limit buckets per client IP', async () => {
  const db = await openMigratedDatabase({ backend: 'sqlite', path: ':memory:' })
  try {
    const auth = createStudioAuth(db.db, { ...config, ipAddress: { ipAddressHeaders: ['x-forwarded-for'] } })
    const signIn = (ip: string) => auth.handler(new Request(config.baseURL + '/api/auth/sign-in/social', {
      method: 'POST', headers: { origin: config.baseURL, 'content-type': 'application/json', 'x-forwarded-for': ip },
      body: JSON.stringify({ provider: 'github', disableRedirect: true }),
    }))
    for (let i = 0; i < 3; i++) assert.equal((await signIn('203.0.113.10')).status, 200)
    assert.equal((await signIn('203.0.113.10')).status, 429)
    assert.equal((await signIn('203.0.113.11')).status, 200)
  } finally { await db.shared.close() }
})
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHmac } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openCurrentTestDatabase as openMigratedDatabase } from './current-schema-fixture'
import { StudioStore } from '../src/db/studio-store'
import type { DatabaseOptions } from '../src/db/kysely-connection'
import { withDisposablePostgres } from '../src/db/disposable-postgres'
import { GitAuthorizationService } from '../src/lib/git-authorization.server'
import { IndependentGitOAuth } from '../src/lib/git-oauth.server'
import { LoginAuthority } from '../src/lib/login-authority.server'
import { createStudioAuth } from '../src/lib/auth.server'
import { requireUser } from '../src/lib/session.server'
import { StoryRepoManager } from '../src/lib/story-repo.server'
import type { AuthConfig } from '../src/lib/auth-config'

const config = { mode: 'oauth', baseURL: 'http://localhost:3000',
  secret: 'test-secret-for-studio-0123456789-abcdef',
  providers: { github: { clientId: 'test-id', clientSecret: 'test-secret' } }
} satisfies AuthConfig

async function conformance(options: DatabaseOptions) {
  const db = await openMigratedDatabase(options)
  const dir = await mkdtemp(join(tmpdir(), 'studio-auth-'))
  try {
    const auth = createStudioAuth(db.db, config)
    const ctx = await auth.$context
    const store = new StudioStore(db.shared)
    const repos = new StoryRepoManager(store, dir, 'oauth')
    async function login(name: string) {
      const user = await ctx.internalAdapter.createUser({ name, email: name + '@example.test', emailVerified: true }, { method: 'test' })
      const session = await ctx.internalAdapter.createSession(user.id, false)
      assert.ok(session)
      const signature = createHmac('sha256', config.secret).update(session.token).digest('base64')
      const cookie = ctx.authCookies.sessionToken.name + '=' + encodeURIComponent(session.token + '.' + signature)
      return { user, cookie }
    }
    const a = await login('author-a')
    const b = await login('author-b')
    const request = (cookie: string, method = 'GET', origin?: string) =>
      new Request(config.baseURL, { method, headers: { cookie, ...(origin ? { origin } : {}) } })
    await assert.rejects(requireUser(store, config, auth, request('')), e => e instanceof Response && e.status === 401)
    await assert.rejects(requireUser(store, config, auth, request(a.cookie, 'POST', 'https://evil.example')), e => e instanceof Response && e.status === 403)
    await assert.rejects(requireUser(store, config, auth, request(a.cookie, 'POST')), e => e instanceof Response && e.status === 403)
    const authorA = await requireUser(store, config, auth, request(a.cookie, 'POST', config.baseURL))
    const authorB = await requireUser(store, config, auth, request(b.cookie))
    assert.equal(authorA.id, a.user.id)
    assert.equal(authorB.id, b.user.id)
    assert.equal((await store.getSettings(authorA.id)).ownerId, authorA.id)
    assert.equal((await store.getSettings(authorB.id)).ownerId, authorB.id)
    await store.setDefaultBudget(authorA.id, { maxTokens: 100 })
    await requireUser(store, config, auth, request(a.cookie))
    assert.deepEqual(JSON.parse((await store.getSettings(authorA.id)).defaultBudgetJson), { maxTokens: 100 })
    assert.deepEqual(JSON.parse((await store.getSettings(authorB.id)).defaultBudgetJson), {})
    await assert.rejects(repos.createStory(authorA.id, { sourceKind: 'local', title: 'Local', repoPath: dir }), e => e instanceof Response && e.status === 403)
    const story = await repos.createStory(authorA.id, { sourceKind: 'managed', title: 'Managed Story' })
    const [thread] = await store.listThreads(authorA.id, story.id)
    assert.ok(thread?.baseSha)
    assert.deepEqual(await store.listStories(authorB.id), [])
    await assert.rejects(repos.createThread(authorB.id, story.id, 'Wrong owner'))
    await assert.rejects(repos.resolveThread(authorB.id, thread.id))
    await assert.rejects(repos.prepareFork(authorB.id, thread.id, 'Wrong owner'))
    await assert.rejects(repos.renameThread(authorB.id, thread.id, 'Wrong owner'))
    // The same database must enforce the limit across auth instances.
    const signIn = (instance: typeof auth) => instance.handler(new Request(config.baseURL + '/api/auth/sign-in/social', {
      method: 'POST', headers: { origin: config.baseURL, 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'github', disableRedirect: true }),
    }))
    for (let i = 0; i < 3; i++) assert.equal((await signIn(auth)).status, 200)
    const restarted = createStudioAuth(db.db, config)
    assert.equal((await signIn(restarted)).status, 429)
    const limit = await db.db.selectFrom('rateLimits').selectAll().executeTakeFirstOrThrow()
    assert.equal(limit.count, 3)
    assert.ok(Number(limit.lastRequest) > 2 ** 31)
  } finally { await db.shared.close(); await rm(dir, { recursive: true, force: true }) }
}
test('real Better Auth sessions on SQLite', () => conformance({ backend: 'sqlite', path: ':memory:' }))
const url = process.env.NT_TEST_PG_URL ?? process.env.DATABASE_URL
test('real Better Auth sessions on Postgres', { skip: !url }, () => withDisposablePostgres(url!, conformance))

test('OAuth callbacks link distinct provider emails only through explicit authenticated linking', async () => {
  const db = await openMigratedDatabase({ backend: 'sqlite', path: ':memory:' })
  try {
    const auth = createStudioAuth(db.db, { ...config, providers: {
      ...config.providers, gitlab: { clientId: 'gitlab-id', clientSecret: 'gitlab-secret' },
    } })
    const ctx = await auth.$context
    // Substitute only the external provider exchange and profile, not the
    // Better Auth session, state, callback, linking or persistence machinery.
    let email = 'personal@example.test'
    for (const provider of ctx.socialProviders) {
      provider.validateAuthorizationCode = async () => ({ accessToken: 'test-access', refreshToken: 'test-refresh' })
      provider.getUserInfo = async () => ({
        user: { name: 'Test author', email, emailVerified: true },
        data: { id: provider.id === 'github' ? '100' : '200' },
      })
    }
    async function flow(provider: 'github' | 'gitlab', cookie?: string) {
      const result = await auth.handler(new Request(config.baseURL + '/api/auth/' + (cookie ? 'link-social' : 'sign-in/social'), {
        method: 'POST', headers: { origin: config.baseURL, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        body: JSON.stringify({ provider, callbackURL: '/', disableRedirect: true }),
      }))
      assert.equal(result.status, 200)
      const url = new URL((await result.json()).url)
      const scopes = url.searchParams.get('scope')?.split(' ') ?? []
      if (provider === 'github') assert.deepEqual(scopes, ['offline_access'])
      else { assert.ok(scopes.includes('api')); assert.ok(scopes.includes('write_repository')) }
      const stateCookies = result.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
      return auth.handler(new Request(config.baseURL + '/api/auth/callback/' + provider + '?code=test&state=' + url.searchParams.get('state'), {
        headers: { cookie: [cookie, stateCookies].filter(Boolean).join('; ') },
      }))
    }
    const github = await flow('github')
    assert.equal(new URL(github.headers.get('location')!, config.baseURL).href, config.baseURL + '/')
    const sessionCookie = github.headers.getSetCookie().find(value => value.startsWith(ctx.authCookies.sessionToken.name + '='))?.split(';')[0]
    assert.ok(sessionCookie)
    const session = await auth.api.getSession({ headers: new Headers({ cookie: sessionCookie }) })
    assert.ok(session)
    const implicit = await flow('gitlab')
    assert.match(implicit.headers.get('location') ?? '', /error=/)
    assert.equal((await auth.api.listUserAccounts({ headers: new Headers({ cookie: sessionCookie }) })).length, 1)
    email = 'work@example.test'
    const explicit = await flow('gitlab', sessionCookie)
    assert.equal(new URL(explicit.headers.get('location')!, config.baseURL).href, config.baseURL + '/')
    const accounts = await auth.api.listUserAccounts({ headers: new Headers({ cookie: sessionCookie }) })
    assert.deepEqual(accounts.map(account => account.providerId).sort(), ['github', 'gitlab'])
    const ownerId = session.user.id
    const githubId = accounts.find(account => account.providerId === 'github')!.id
    const authorizationConfig = { ...config, providers: { ...config.providers, gitlab: { clientId: 'gitlab-id', clientSecret: 'gitlab-secret' } } }
    const authority = new LoginAuthority({ backend: 'sqlite', path: ':memory:' })
    const service = new GitAuthorizationService(db.shared, authorizationConfig, auth, authority, new IndependentGitOAuth(authorizationConfig, {}), undefined)
    const connection = await service.useLogin(ownerId, githubId)
    assert.equal(await service.connections.token(ownerId, connection.id), 'test-access')
    await db.db.updateTable('accounts').set({ accessTokenExpiresAt: new Date(0).toISOString() }).where('id', '=', githubId).execute()
    const provider = ctx.socialProviders.find(p => p.id === 'github')!
    let enter!: () => void
    let release!: () => void
    const entered = new Promise<void>(resolve => { enter = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    let rotations = 0
    provider.refreshAccessToken = async token => {
      rotations++
      assert.equal(token, 'test-refresh')
      enter()
      await gate
      return { accessToken: 'rotated-access', refreshToken: 'rotated-refresh', accessTokenExpiresAt: new Date(Date.now() + 600000) }
    }
    const pending = service.connections.token(ownerId, connection.id)
    await entered
    await assert.rejects(service.connections.token(ownerId, connection.id))
    assert.equal(rotations, 1)
    release()
    assert.equal(await pending, 'rotated-access')
    assert.equal(await service.connections.token(ownerId, connection.id), 'rotated-access')
    const stored = await db.db.selectFrom('accounts').selectAll().where('id', '=', githubId).executeTakeFirstOrThrow()
    assert.notEqual(stored.accessToken, 'rotated-access')
    assert.notEqual(stored.refreshToken, 'rotated-refresh')
    await db.db.updateTable('accounts').set({ accessTokenExpiresAt: new Date(0).toISOString() }).where('id', '=', githubId).execute()
    provider.refreshAccessToken = async () => { throw new Error('private-provider-error') }
    await assert.rejects(service.connections.token(ownerId, connection.id), error =>
      error instanceof Error && /Reauthorize/.test(error.message) && !error.message.includes('private-provider-error'))
    assert.equal((await service.connections.get(ownerId, connection.id)).state, 'reauthorize')
    await assert.rejects(service.connections.token(ownerId, connection.id))
    await assert.rejects(service.useLogin(ownerId, githubId), /Renew the login/)
  } finally { await db.shared.close() }
})
