import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createHmac, randomUUID } from 'node:crypto'
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, type Request as BrowserRequest } from 'playwright'
import { openCurrentDeployment } from './current-schema-fixture'
import { createStudioAuth } from '../src/lib/auth.server'
import { StudioStore } from '../src/db/studio-store'
import { openGeneralSettings, railAction } from './shell-fixture'
import { StoryRepoManager } from '../src/lib/story-repo.server'

async function freePort() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  await new Promise<void>(resolve => server.close(() => resolve()))
  return address.port
}

test('production OAuth HTTP boundary rejects invalid boot configuration before listening', async () => {
  for (const config of [{ STUDIO_AUTH_MODE: 'local', HOST: '0.0.0.0' },
    { STUDIO_AUTH_MODE: 'oauth', HOST: '127.0.0.1', BETTER_AUTH_URL: 'https://studio.example', BETTER_AUTH_SECRET: 'weak' }]) {
    const port = await freePort()
    const child = spawn(process.execPath, ['.output/server/index.mjs'], {
      env: { PATH: process.env.PATH, PORT: String(port), ...config }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let logs = ''
    child.stdout.on('data', chunk => { logs += chunk })
    child.stderr.on('data', chunk => { logs += chunk })
    try {
      const [code] = await Promise.race([once(child, 'exit'), delay(8000).then(() => { throw new Error('Invalid configuration did not exit') })])
      assert.notEqual(code, 0)
      assert.doesNotMatch(logs, /Listening on/)
      assert.match(logs, /loopback listener|BETTER_AUTH_SECRET/)
    } finally { if (child.exitCode === null) child.kill() }
  }
})

test('production OAuth pages, API/SSE, and server functions isolate tenants', { timeout: 180_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-auth-http-'))
  const dataDir = join(dir, 'data')
  await mkdir(dataDir)
  const port = await freePort()
  const base = 'http://127.0.0.1:' + port
  const config = { mode: 'oauth' as const, baseURL: base, secret: 'test-secret-for-studio-0123456789-abcdef',
    providers: { github: { clientId: 'test-id', clientSecret: 'test-secret' } } }
  const connection = await openCurrentDeployment(dataDir, dataDir + '-git')
  const auth = createStudioAuth(connection.db, config)
  const ctx = await auth.$context
  const store = new StudioStore(connection.shared)
  async function user(name: string, image?: string) {
    const user = await ctx.internalAdapter.createUser({ name, email: name + '@example.test', emailVerified: true, image }, { method: 'test' })
    const session = await ctx.internalAdapter.createSession(user.id, false)
    assert.ok(session)
    const signature = createHmac('sha256', config.secret).update(session.token).digest('base64')
    const value = encodeURIComponent(session.token + '.' + signature)
    return { id: user.id, value, cookie: ctx.authCookies.sessionToken.name + '=' + value }
  }
  const a = await user('author-a', 'data:image/svg+xml,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22%20width=%2232%22%20height=%2232%22/%3E')
  const b = await user('author-b')
  // A linked account with no usable token must fail locally, without contacting
  // GitHub, and the production browser must offer a reconnect path.
  const loginAccount = await ctx.internalAdapter.createAccount({ userId: a.id, providerId: 'github', accountId: 'expired-test-account' })
  const repos = new StoryRepoManager(store, dataDir, 'oauth', undefined, { workspaceDir: dataDir + '-git' })
  const story = await repos.createStory(a.id, { sourceKind: 'managed', title: 'Private Story A' })
  const [thread] = await store.listThreads(a.id, story.id)
  assert.ok(thread)
  await connection.shared.close()
  const server = spawn(process.execPath, ['.output/server/index.mjs'], { env: {
    PATH: process.env.PATH, HOME: dir, PORT: String(port), HOST: '127.0.0.1', STUDIO_DATA_DIR: dataDir,
    DATABASE_URL: '', STUDIO_GIT_CACHE_DIR: dataDir + '-git',
    STUDIO_AUTH_MODE: 'oauth', PI_OFFLINE: '1', BETTER_AUTH_URL: base, BETTER_AUTH_SECRET: config.secret,
    GITHUB_CLIENT_ID: 'test-id', GITHUB_CLIENT_SECRET: 'test-secret', NT_PI_CREDENTIAL_KEY: Buffer.alloc(32, 1).toString('base64'),
    // Embedded startup can fill absent values from the developer's repo .env.
    // An explicitly disabled provider must stay disabled in this fixture.
    GITLAB_CLIENT_ID: '', GITLAB_CLIENT_SECRET: '', GITLAB_GIT_OAUTH_CLIENT_ID: '', GITLAB_GIT_OAUTH_CLIENT_SECRET: '',
    GITHUB_GIT_OAUTH_CLIENT_ID: 'fixture-independent', GITHUB_GIT_OAUTH_CLIENT_SECRET: 'fixture-private-secret',
    NT_GIT_CREDENTIAL_KEY: Buffer.alloc(32, 2).toString('base64'),
  }, stdio: ['ignore', 'pipe', 'pipe'] })
  let logs = ''
  server.stdout.on('data', chunk => { logs += chunk })
  server.stderr.on('data', chunk => { logs += chunk })
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  const request = (path: string, cookie?: string, options: RequestInit = {}) => fetch(base + path, {
    redirect: 'manual', ...options, headers: { ...(cookie ? { cookie } : {}), ...options.headers },
  })
  try {
    for (let i = 0; i < 100; i++) {
      try { if ((await request('/login')).ok) break } catch {}
      if (i === 99) throw new Error('Studio did not start')
      await delay(100)
    }
    assert.equal((await request('/')).headers.get('location'), '/login')
    assert.equal((await request('/accounts')).headers.get('location'), '/login')
    const storyPath = '/stories/' + story.id
    const threadPath = storyPath + '/' + thread.id
    const loginRedirect = new URL((await request(threadPath)).headers.get('location')!, base)
    assert.equal(loginRedirect.pathname, '/login')
    assert.equal(loginRedirect.searchParams.get('returnTo'), threadPath)
    assert.equal((await request(threadPath, b.cookie)).status, 404)
    assert.equal((await request('/stories/' + randomUUID() + '/' + thread.id, a.cookie)).status, 404)
    assert.equal((await request(threadPath, a.cookie)).status, 200)
    for (const path of ['/api/auth/get-access-token', '/api/auth/refresh-token']) {
      assert.equal((await request(path, a.cookie, { method: 'POST',
        headers: { origin: base, 'content-type': 'application/json' }, body: '{}' })).status, 404)
    }
    assert.equal((await request('/api/auth/callback/gitlab?code=test&state=test')).status, 404)
    const git = '/api/git-authorization'
    const gitAction = (cookie: string, action: object, origin = base) => request(git, cookie, {
      method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(action),
    })
    assert.equal((await request(git)).status, 401)
    assert.equal((await request('/settings')).headers.get('location'), '/login')
    assert.equal((await gitAction(a.cookie, { action: 'authorize', provider: 'github' }, 'https://evil.example')).status, 403)
    assert.equal((await gitAction(b.cookie, { action: 'use-login', accountId: loginAccount.id })).status, 404)
    assert.equal((await gitAction(a.cookie, { action: 'remove-login', accountId: loginAccount.id })).status, 409)
    assert.equal((await request('/api/auth/unlink-account', a.cookie, { method: 'POST', headers: { origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ accountId: loginAccount.id }) })).status, 404)
    const start = await gitAction(a.cookie, { action: 'authorize', provider: 'github' })
    assert.equal(start.status, 200)
    const authorization = new URL((await start.json()).url)
    assert.equal(authorization.origin, 'https://github.com')
    assert.equal(authorization.searchParams.get('client_id'), 'fixture-independent')
    assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256')
    assert.equal(authorization.searchParams.get('redirect_uri'), base + '/api/git-authorization/callback/github')
    assert.ok(!authorization.href.includes('fixture-private-secret'))
    const callback = git + '/callback/github?error=access_denied&state=' + authorization.searchParams.get('state')
    assert.equal((await request(callback)).status, 401)
    assert.equal((await request(callback, b.cookie)).headers.get('location'), '/settings?section=git&gitResult=failed')
    assert.equal((await request(callback, a.cookie)).headers.get('location'), '/settings?section=git&gitResult=failed')
    assert.equal((await request(callback, a.cookie)).headers.get('location'), '/settings?section=git&gitResult=failed')
    assert.deepEqual((await (await request(git, b.cookie)).json()).connections, [])
    const automaticallyConnected = (await (await request(git, a.cookie)).json()).connections
    assert.equal(automaticallyConnected.length, 1)
    assert.equal(automaticallyConnected[0].loginAccountId, loginAccount.id)
    assert.equal(automaticallyConnected[0].state, 'reauthorize')
    const pi = '/api/pi-credentials'
    const credentialAction = (cookie: string, action: object, origin = base) => request(pi, cookie, {
      method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(action),
    })
    const secret = 'sk-http-fixture-not-a-real-key'
    const add = { action: 'save', provider: 'openai', key: secret }
    assert.equal((await request(pi)).status, 401)
    assert.equal((await credentialAction(a.cookie, add, 'https://evil.example')).status, 403)
    const saved = await credentialAction(a.cookie, add)
    assert.equal(saved.status, 200)
    assert.doesNotMatch(await saved.text(), new RegExp(secret))
    assert.deepEqual((await (await request(pi, b.cookie)).json()).connected, [])
    assert.equal((await credentialAction(b.cookie, { action: 'test', provider: 'openai' })).status, 409)
    assert.equal((await credentialAction(b.cookie, { action: 'remove', provider: 'openai' })).status, 200)
    assert.deepEqual((await (await request(pi, a.cookie)).json()).connected, [{ providerId: 'openai', type: 'api_key' }])
    assert.equal((await credentialAction(a.cookie, { action: 'remove', provider: 'openai' })).status, 200)
    assert.doesNotMatch(logs, new RegExp(secret))
    const turn = '/api/threads/' + thread.id + '/turn'
    const events = '/api/threads/' + thread.id + '/events'
    for (const path of [turn, events]) {
      const anonymous = await request(path)
      assert.equal(anonymous.status, 401)
      assert.equal((await anonymous.json()).error, 'Authentication required')
      assert.equal((await request(path, b.cookie)).status, 404)
    }
    for (const action of [{ objective: 'Steal', mode: 'collaborative' }, { action: 'fork', checkpointId: 'wrong', title: 'Steal' }]) {
      assert.equal((await request(turn, b.cookie, { method: 'POST',
        headers: { origin: base, 'content-type': 'application/json' }, body: JSON.stringify(action) })).status, 404)
      assert.equal((await request(turn, a.cookie, { method: 'POST',
        headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: JSON.stringify(action) })).status, 403)
    }
    assert.equal((await request(turn, a.cookie)).status, 200)
    assert.equal((await request('/api/dashboard/stream')).status, 401)
    const dashboardStream = await request('/api/dashboard/stream', a.cookie)
    assert.equal(dashboardStream.status, 200)
    await dashboardStream.body?.cancel()
    const stream = await request(events, a.cookie)
    assert.equal(stream.status, 200)
    await stream.body?.cancel()
    const disabled = await request('/api/auth/sign-in/social', undefined, { method: 'POST',
      headers: { origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'gitlab' }) })
    assert.equal(disabled.status, 404)
    assert.equal((await request('/api/auth/link-social', a.cookie, { method: 'POST',
      headers: { origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'gitlab' }) })).status, 404)
    const login = await request('/api/auth/sign-in/social', undefined, { method: 'POST',
      headers: { origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'github', disableRedirect: true }) })
    assert.equal(login.status, 200)
    const oauthURL = new URL((await login.json()).url)
    assert.equal(oauthURL.searchParams.get('scope'), 'offline_access')
    browser = await chromium.launch({ headless: true })
    const anonymousPage = await browser.newPage()
    await anonymousPage.goto(base)
    await anonymousPage.getByRole('button', { name: 'Continue with GitHub' }).waitFor()
    assert.equal(await anonymousPage.getByRole('button', { name: 'Continue with GitLab' }).count(), 0)
    await anonymousPage.close()
    const context = await browser.newContext()
    await context.addCookies([{ name: ctx.authCookies.sessionToken.name, value: a.value, url: base }])
    const page = await context.newPage()
    const rpc: BrowserRequest[] = []
    page.on('request', req => { if (new URL(req.url()).pathname.startsWith('/_serverFn/')) rpc.push(req) })
    await page.goto(base + '/login?returnTo=' + encodeURIComponent(threadPath))
    await page.waitForURL(base + threadPath)
    await page.getByRole('link', { name: 'Private Story A' }).waitFor()
    await page.getByRole('button', { name: 'Thread settings', exact: true }).click()
    await page.getByRole('button', { name: 'Save Thread settings' }).waitFor()
    await page.getByRole('button', { name: 'Save Thread settings' }).click()
    await page.getByRole('dialog', { name: 'Thread settings', exact: true }).waitFor({ state: 'hidden' })
    await railAction(page, 'Thread', thread.title, 'Rename')
    await page.getByLabel('Title', { exact: true }).fill('Renamed Thread')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await page.getByRole('link', { name: 'Renamed Thread' }).waitFor()
    await page.getByRole('button', { name: 'New Thread for Private Story A', exact: true }).click()
    await page.getByLabel('Title', { exact: true }).fill('Second Thread')
    await page.getByRole('button', { name: 'Create', exact: true }).click()
    await page.getByRole('link', { name: 'Second Thread', exact: true }).waitFor()
    const threadCalls = rpc.filter(req => decodeURIComponent(req.url()).includes(thread.id) || req.postData()?.includes(thread.id))
    assert.ok(threadCalls.some(req => req.method() === 'GET'), 'Expected real Thread read RPC')
    assert.ok(threadCalls.some(req => req.method() === 'POST'), 'Expected real Thread mutation RPC')
    const storyCalls = rpc.filter(req => req.method() === 'POST' && req.postData()?.includes(story.id))
    assert.ok(storyCalls.length, 'Expected real Story mutation RPC')
    for (const req of [...threadCalls, ...storyCalls]) {
      const response = await request(req.url().slice(base.length), b.cookie, {
        method: req.method(), headers: { 'x-tsr-serverFn': 'true', origin: base, 'content-type': 'application/json' },
        body: req.postData() ?? undefined,
      })
      const anonymous = await request(req.url().slice(base.length), undefined, {
        method: req.method(), headers: { 'x-tsr-serverFn': 'true', origin: base, 'content-type': 'application/json' },
        body: req.postData() ?? undefined,
      })
      assert.equal(anonymous.status, 401)
      if (req.method() === 'POST') {
        const csrf = await request(req.url().slice(base.length), a.cookie, {
          method: 'POST', headers: { 'x-tsr-serverFn': 'true', origin: 'https://evil.example', 'content-type': 'application/json' },
          body: req.postData() ?? undefined,
        })
        assert.equal(csrf.status, 403)
      }
      assert.ok([403, 404].includes(response.status), 'Cross-tenant RPC returned ' + response.status + ': ' + req.method() + ' ' + req.url() + ' ' + (await response.text()).slice(0, 1200))
    }
    await page.getByRole('button', { name: 'New Story', exact: true }).click()
    assert.equal(await page.getByRole('radio', { name: 'GitHub', exact: true }).count(), 0, 'Login alone is not Git authorization')
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()
    // Account navigation must keep the document alive (client-side routing).
    await page.evaluate(() => { document.documentElement.dataset.accountNavigation = 'same-document' })
    await page.getByRole('navigation', { name: 'Studio navigation' }).getByRole('button', { name: 'Account', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Sign out', exact: true }).waitFor()
    await page.getByRole('menuitem', { name: 'Settings' }).click()
    await page.waitForURL(url => url.pathname === '/settings' && url.searchParams.get('returnTo')?.startsWith(storyPath + '/') === true)
    assert.equal(await page.locator('html').getAttribute('data-account-navigation'), 'same-document')
    await page.getByRole('tab', { name: 'Login methods' }).click()
    await page.getByRole('button', { name: 'Link GitHub login' }).waitFor()
    assert.equal(await page.getByRole('button', { name: 'Link GitLab login' }).count(), 0)
    await page.getByRole('tab', { name: 'Git connections' }).click()
    await page.getByText('Reauthorization required', { exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: 'Use login for Git' }).count(), 0)
    await page.getByRole('tab', { name: 'Model connections' }).waitFor()
    await page.getByRole('link', { name: 'NovelTea Studio home' }).waitFor()
    assert.equal(await page.getByRole('button', { name: 'Sign out', exact: true }).count(), 0)
    const account = page.getByRole('button', { name: 'Account', exact: true })
    await account.locator('img').waitFor()
    await account.focus()
    await page.keyboard.press('Enter')
    await page.getByText('author-a@example.test', { exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await page.getByRole('menu').waitFor({ state: 'hidden' })
    await page.getByRole('main', { name: 'Settings', exact: true }).waitFor()
    await page.getByRole('link', { name: 'NovelTea Studio home' }).click()
    await page.waitForURL(base + '/')
    await page.getByRole('region', { name: 'Stories' }).getByRole('link', { name: /Private Story A/ }).waitFor()
    await page.getByRole('button', { name: 'Account', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Sign out' }).click()
    await page.waitForURL(base + '/login')
    await page.getByRole('button', { name: 'Continue with GitHub' }).waitFor()
    assert.equal((await request(turn, a.cookie)).status, 401, 'Sign out must revoke the session')
    assert.deepEqual(await page.evaluate(() => [sessionStorage.getItem('studio.story'), sessionStorage.getItem('studio.thread')]), [null, null])
    assert.equal(await page.getByRole('button', { name: 'Account', exact: true }).count(), 0)
    // Reuse the same browser tab/storage to exercise the account switch boundary.
    await context.addCookies([{ name: ctx.authCookies.sessionToken.name, value: b.value, url: base }])
    const bPage = page
    await bPage.goto(base)
    await bPage.getByText('Create or connect a Story to begin.').waitFor()
    await bPage.getByRole('button', { name: 'Account', exact: true }).getByText('A', { exact: true }).waitFor()
    assert.equal(await bPage.getByRole('link', { name: 'Private Story A' }).count(), 0)
    await bPage.getByRole('button', { name: 'New Story', exact: true }).click()
    assert.equal(await bPage.getByRole('radio', { name: 'Connect local Git repository' }).count(), 0)
    assert.equal(await bPage.getByRole('radio', { name: 'GitHub', exact: true }).count(), 0)
    await bPage.getByLabel('Title', { exact: true }).fill('Private Story B')
    await bPage.getByRole('button', { name: 'Create', exact: true }).click()
    await bPage.getByRole('link', { name: 'Private Story B' }).waitFor()
  } catch (error) { throw new Error('OAuth HTTP smoke failed: ' + String(error) + '\nServer logs:\n' + logs, { cause: error }) }
  finally {
    await browser?.close()
    if (server.exitCode === null) { server.kill(); await once(server, 'exit') }
    await rm(dir, { recursive: true, force: true })
  }
})


test('split production web and agent-worker start with disjoint credentials and proxy owner-scoped SSE', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-split-http-'))
  const dataDir = join(dir, 'data')
  await mkdir(dataDir)
  const base = 'http://127.0.0.1:' + await freePort()
  const workerPort = await freePort()
  const workerUrl = 'http://127.0.0.1:' + workerPort
  const token = 'test-agent-rpc-token-0123456789abcdef'
  const config = { mode: 'oauth' as const, baseURL: base, secret: 'test-secret-for-studio-0123456789-abcdef',
    providers: { github: { clientId: 'test-id', clientSecret: 'test-secret' } } }
  const workerGit = join(dir, 'worker-git')
  const connection = await openCurrentDeployment(dataDir, workerGit)
  const ctx = await createStudioAuth(connection.db, config).$context
  const store = new StudioStore(connection.shared)
  async function user(name: string) {
    const user = await ctx.internalAdapter.createUser({ name, email: name + '@example.test', emailVerified: true }, { method: 'test' })
    const session = await ctx.internalAdapter.createSession(user.id, false)
    assert.ok(session)
    const sig = createHmac('sha256', config.secret).update(session.token).digest('base64')
    return { id: user.id, cookie: ctx.authCookies.sessionToken.name + '=' + encodeURIComponent(session.token + '.' + sig) }
  }
  const a = await user('split-a')
  const b = await user('split-b')
  const repos = new StoryRepoManager(store, dataDir, 'oauth', undefined, { workspaceDir: workerGit })
  const story = await repos.createStory(a.id, { sourceKind: 'managed', title: 'Split story' })
  const [thread] = await store.listThreads(a.id, story.id)
  assert.ok(thread)
  await connection.shared.close()
  const common = { HOME: dir, STUDIO_DATA_DIR: dataDir, STUDIO_AUTH_MODE: 'oauth', NT_AGENT_RPC_TOKEN: token, PI_OFFLINE: '1' }
  const workerEnv = { ...common, PATH: process.env.PATH, STUDIO_GIT_CACHE_DIR: workerGit,
    NT_AGENT_RPC_PORT: String(workerPort), NT_PI_CREDENTIAL_KEY: Buffer.alloc(32, 1).toString('base64') }
  const webEnv = { ...common, PATH: '/nonexistent', PORT: new URL(base).port, HOST: '127.0.0.1', NT_AGENT_RPC_URL: workerUrl,
    BETTER_AUTH_URL: base, BETTER_AUTH_SECRET: config.secret, GITHUB_CLIENT_ID: 'test-id', GITHUB_CLIENT_SECRET: 'test-secret' }
  const children: ReturnType<typeof spawn>[] = []
  let logs = ''
  function launch(args: string[], env: NodeJS.ProcessEnv) {
    const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    children.push(child)
    child.stdout?.on('data', chunk => { logs += chunk })
    child.stderr?.on('data', chunk => { logs += chunk })
    return child
  }
  async function ready(url: string, headers?: Record<string, string>) {
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(url, { headers })).ok) return } catch {}
      await delay(100)
    }
    throw new Error('Split service did not start: ' + url + '\n' + logs)
  }
  const workerArgs = ['--import', 'tsx', 'src/lib/agent-worker-cli.ts']
  const webArgs = ['.output/server/index.mjs']
  try {
    const sandboxTokenFile = join(dir, 'sandbox-token')
    await writeFile(sandboxTokenFile, 's'.repeat(48), { mode: 0o600 })
    for (const [args, env] of [[workerArgs, { ...workerEnv, NT_PI_CREDENTIAL_KEY: undefined }],
      [workerArgs, { ...workerEnv, NT_AGENT_RPC_TOKEN: undefined }],
      [workerArgs, { ...workerEnv, NT_REQUIRE_SANDBOX_TOOLS: '1' }],
      [workerArgs, { ...workerEnv, NT_REQUIRE_SANDBOX_TOOLS: '1', NT_SANDBOX_SOCKET: join(dir, 'missing.sock'), NT_SANDBOX_TOKEN_FILE: sandboxTokenFile }],
      [webArgs, { ...webEnv, NT_AGENT_RPC_TOKEN: undefined }],
      [webArgs, { ...webEnv, NT_AGENT_RPC_URL: undefined }]] as const) {
      const child = launch([...args], env)
      const [code] = await Promise.race([once(child, 'exit'), delay(5000).then(() => { throw new Error('Invalid split configuration did not exit') })])
      assert.notEqual(code, 0)
    }
    launch(workerArgs, workerEnv)
    await ready(workerUrl + '/health', { authorization: 'Bearer ' + token })
    launch(webArgs, webEnv)
    await ready(base + '/login')
    // Web has no Git executable and has not initialized its default workspace.
    await assert.rejects(access(dataDir + '-git'), { code: 'ENOENT' })
    const path = base + '/api/threads/' + thread.id + '/events'
    assert.equal((await fetch(path)).status, 401)
    assert.equal((await fetch(path, { headers: { cookie: b.cookie } })).status, 404)
    const response = await fetch(path, { headers: { cookie: a.cookie } })
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/)
    const reader = response.body!.getReader()
    try {
      const frame = await reader.read()
      assert.match(new TextDecoder().decode(frame.value), /event: snapshot/)
    } finally { await reader.cancel() }
    const pi = await fetch(base + '/api/pi-credentials', { headers: { cookie: a.cookie } })
    assert.equal(pi.status, 200)
    assert.deepEqual((await pi.json()).connected, [])
    await assert.rejects(access(dataDir + '-git'), { code: 'ENOENT' })
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit')
      child.kill('SIGKILL')
      await exited
    }
    await rm(dir, { recursive: true, force: true })
  }
})
