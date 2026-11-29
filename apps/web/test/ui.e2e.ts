import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn, execFileSync } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, type Page } from 'playwright'
import { symmetricEncrypt } from 'better-auth/crypto'
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite'
import type { PiRunRequest, PiRuntimeProvider } from '@noveltea/engine'
import { openMigratedDatabase } from '../src/db/migrations'
import { StudioStore } from '../src/db/studio-store'
import { KyselySteeringStore } from '../src/db/steering-store'
import { createStudioAuth } from '../src/lib/auth.server'
import { StoryRepoManager } from '../src/lib/story-repo.server'
import { SettingsService } from '../src/lib/settings.server'
import { EmbeddedTurnService } from '../src/lib/embedded-turn-service.server'
import { PiVault } from '../src/lib/pi-credentials.server'
import { PublicationService } from '../src/lib/publication.server'
import { GitHosting } from '../src/lib/git-hosting.server'
import { workerFixture } from './worker-fixture'
import { gitHostFixture } from './git-host-fixture'

const artifacts = resolve('../../.local/ui-qa')
const record = (type: string, name: string, fields: string, body: string) =>
  `---\nschema: '0.1'\ntype: ${type}\nid: ${type}.${name}\ntitle: ${name}\nstatus: draft\ndecisions: []\n${fields}---\n${body}\n`
async function tool(request: PiRunRequest, name: string, args: Record<string, unknown> = {}) {
  const match = request.tools.find(candidate => candidate.name === name)
  assert.ok(match, 'Expected tool ' + name)
  return match.execute('scripted', args, undefined, undefined, {} as Parameters<typeof match.execute>[4])
}
async function freePort() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  await new Promise<void>(resolve => server.close(() => resolve()))
  return address.port
}
async function catalogEndpoint() {
  // The build assigns a content-derived ID; resolve it from the production RPC registration.
  const dir = '.output/server/_ssr'
  for (const file of await readdir(dir)) {
    if (!file.startsWith('studio.functions-') || !file.endsWith('.mjs')) continue
    const match = /id: "([^"]+)",\s*name: "getStoryCatalog"/.exec(await readFile(join(dir, file), 'utf8'))
    if (match) return '/_serverFn/' + match[1]
  }
  throw new Error('Compiled getStoryCatalog RPC not found; build Studio first')
}
async function overflow(page: Page) {
  const offenders = await page.locator('html, .chat, .transcript, .inspector, .story-inspector-body, .sidebar, [role="dialog"], [role="alertdialog"]').evaluateAll(elements =>
    elements.filter(el => el.clientWidth > 0 && el.scrollWidth > el.clientWidth)
      .map(el => ({ class: el.className, scroll: el.scrollWidth, client: el.clientWidth })))
  assert.deepEqual(offenders, [], 'Horizontal overflow')
}

for (const mobile of [false, true]) {
const provider = mobile ? 'gitlab' : 'github'
const viewport = mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 }
const device = mobile ? 'mobile' : 'desktop'
const review = mobile ? 'Merge Request' : 'Pull Request'
test('offline production split Web (' + device + ', ' + provider + '): real worker Trace survives reload and publishes a verified Draft review', { timeout: 90_000 }, async t => {
  // Fail closed even when someone bypasses the package script.
  const links = JSON.parse(execFileSync('ip', ['-j', 'link'], { encoding: 'utf8' })) as { ifname: string }[]
  assert.deepEqual(links.map(link => link.ifname), ['lo'], 'Run test:ui inside the isolated network namespace')
  assert.equal(execFileSync('ip', ['route'], { encoding: 'utf8' }).trim(), '')
  assert.equal(execFileSync('ip', ['-6', 'route', 'show', 'default'], { encoding: 'utf8' }).trim(), '')
  const host = await gitHostFixture(true, {
    'characters/mara.md': record('character', 'mara', 'motivation: Bring the boats home.\n', 'Mara watches the harbr.'),
    'creative-direction/harbor.md': record('creative-direction', 'harbor',
      'premise: A watchkeeper races the tide.\ncentral_conflict: The fleet cannot see the fog bank.\ngenre: Adventure\ntone: Quiet tension\nplayer_experience: Warn the fleet.\nscope: One evening on the quay.\n', 'Mara keeps watch.'),
  }, true)
  t.after(() => host.close())
  const root = await mkdtemp(join(tmpdir(), 'studio-ui-'))
  const dataDir = join(root, 'data')
  await mkdir(dataDir)
  await mkdir(artifacts, { recursive: true })
  t.after(() => rm(root, { recursive: true, force: true }))
  const base = 'http://127.0.0.1:' + await freePort()
  const config = { mode: 'oauth' as const, baseURL: base, secret: 'fixture-studio-secret-0123456789abcdef',
    providers: { [provider]: { clientId: 'fixture', clientSecret: 'fixture' } } }
  const db = await openMigratedDatabase({ backend: 'sqlite', path: join(dataDir, 'studio.sqlite') })
  const saver = SqliteSaver.fromConnString(join(root, 'checkpoints.sqlite'))
  const ctx = await createStudioAuth(db.db, config).$context
  const user = await ctx.internalAdapter.createUser({ name: 'UI Author', email: 'ui@example.test', emailVerified: true }, { method: 'test' })
  const session = await ctx.internalAdapter.createSession(user.id, false)
  assert.ok(session)
  const cookie = encodeURIComponent(session.token + '.' + createHmac('sha256', config.secret).update(session.token).digest('base64'))
  await ctx.internalAdapter.createAccount({ userId: user.id, providerId: provider, accountId: 'fixture-' + provider,
    accessToken: await symmetricEncrypt({ key: ctx.secretConfig, data: host.token }) })
  const store = new StudioStore(db.shared)
  await store.ensureUser({ id: user.id, name: user.name, email: user.email, role: "author" })
  await store.setSettings(user.id, [{ id: 'fixture', name: 'Fixture', provider: 'test', modelId: 'scripted',
    thinking: 'medium', scopes: ['planner', 'author', 'reviewer'] }], {})
  const hosting = new GitHosting({}, async () => { throw new Error('Remote access must be resolved by web') })
  const repos = new StoryRepoManager(store, dataDir, 'oauth', hosting, { workspaceDir: join(root, 'git') })
  const vault = new PiVault(db.shared, Buffer.alloc(32, 7))
  const settings = new SettingsService(store, async () => ({ models: [{ provider: 'test', id: 'scripted', thinkingLevels: ['medium'] }], message: null }))
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let entered!: () => void
  const writing = new Promise<void>(resolve => { entered = resolve })
  let calls = 0
  const runtime: PiRuntimeProvider = { async run(request) {
    switch (++calls) {
      case 1: await tool(request, 'dispatch_units', { units: [{ objective: 'Fix typo', skills: ['nt-narrative-composition'], review: 'trivial' }] }); break
      case 2: entered(); await gate; await tool(request, 'edit', { path: '/story/characters/mara.md', oldText: 'harbr', newText: 'harbor' }); break
      case 3: await tool(request, 'complete_turn'); break
      default: throw new Error('Unexpected scripted call ' + calls)
    }
    return { tokens: 7, costUsd: 0.01 }
  } }
  const turns = new EmbeddedTurnService(store, repos, settings, { runtime, checkpointer: saver,
    skillsDir: process.env.NOVELTEA_SKILLS_DIR ?? join(homedir(), 'dev/noveltea-skills/skills'),
    steeringStore: new KyselySteeringStore(db.shared), tracing: { enabled: false } })
  const providerFor = (kind: 'github' | 'gitlab') => host.providers[kind]
  const worker = await workerFixture({ store, repos, turns, inspector: turns.inspector,
    publication: new PublicationService(store, repos, turns, hosting, providerFor), vault }, hosting, providerFor)
  const server = spawn(process.execPath, ['.output/server/index.mjs'], { env: {
    PATH: '/nonexistent', HOME: root, HOST: '127.0.0.1', PORT: new URL(base).port, STUDIO_DATA_DIR: dataDir,
    STUDIO_AUTH_MODE: 'oauth', BETTER_AUTH_URL: base, BETTER_AUTH_SECRET: config.secret,
    [provider.toUpperCase() + '_CLIENT_ID']: 'fixture', [provider.toUpperCase() + '_CLIENT_SECRET']: 'fixture',
    [provider.toUpperCase() + '_API_URL']: host.apiURL + (mobile ? '/api/v4' : ''), [provider.toUpperCase() + '_GIT_URL']: host.gitURL,
    NT_AGENT_RPC_URL: worker.url, NT_AGENT_RPC_TOKEN: worker.token,
  }, stdio: ['ignore', 'pipe', 'pipe'] })
  let logs = ''
  server.stdout.on('data', chunk => { logs += chunk })
  server.stderr.on('data', chunk => { logs += chunk })
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  try {
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(base + '/login')).ok) break } catch {}
      if (i === 99) throw new Error('Studio did not start')
      await delay(100)
    }
    browser = await chromium.launch({ headless: true })
    const context = await browser.newContext({ viewport, colorScheme: 'dark' })
    await context.addCookies([{ name: ctx.authCookies.sessionToken.name, value: cookie, url: base }])
    const page = await context.newPage()
    page.setDefaultTimeout(10000)
    const errors: string[] = []
    const outside: string[] = []
    const requests: string[] = []
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
    page.on('pageerror', error => errors.push(error.message))
    page.on('request', request => {
      const url = new URL(request.url())
      if (url.origin !== base && ['http:', 'https:'].includes(url.protocol)) outside.push(url.origin)
      if (request.method() === 'GET') requests.push(url.pathname)
    })
    await page.addInitScript(() => localStorage.setItem('studio.appearance', 'system'))
    async function capture(state: string) {
      for (const theme of ['dark', 'light'] as const) {
        await page.emulateMedia({ colorScheme: theme })
        await page.locator(theme === 'dark' ? 'html.dark' : 'html:not(.dark)').waitFor()
        await overflow(page)
        await page.screenshot({ animations: 'disabled', path: join(artifacts, 'split-' + device + '-' + theme + '-' + state + '.png') })
      }
      await page.emulateMedia({ colorScheme: 'dark' })
    }
    await page.goto(base)
    await page.getByText('Select or create a Story', { exact: true }).waitFor()
    await capture('empty')
    if (mobile) await page.getByRole('button', { name: 'Open Stories and Threads' }).click()
    await page.getByRole('button', { name: 'New Story', exact: true }).click()
    await page.getByRole('radio', { name: mobile ? 'GitLab' : 'GitHub' }).click()
    await page.getByLabel('Title', { exact: true }).fill('Harbor')
    await page.getByRole('combobox', { name: 'Repository' }).click()
    await page.getByRole('option', { name: 'org/repo' }).click()
    await page.getByRole('button', { name: 'Create', exact: true }).click()
    if (!mobile) await page.getByRole('button', { name: 'Harbor', exact: true }).waitFor()
    await page.getByText('Live', { exact: true }).waitFor()
    const [story] = await store.listStories(user.id)
    assert.ok(story)
    const [thread] = await store.listThreads(user.id, story.id)
    assert.ok(thread)
    const catalog = await catalogEndpoint()
    await page.getByLabel('Author prompt').fill('Fix the harbor typo')
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await page.getByText('Work unit: Fix typo', { exact: true }).waitFor()
    await writing
    await page.reload()
    await page.getByText('Live', { exact: true }).waitFor()
    await page.getByText('Work unit: Fix typo', { exact: true }).waitFor()
    assert.equal(await page.getByRole('region', { name: 'Active Trace' }).count(), 1)
    assert.ok(requests.includes(catalog), 'Expected initial real catalog fetch')
    await delay(700)
    const from = requests.length
    await delay(3600)
    assert.deepEqual(requests.slice(from).filter(path => path === catalog || path === '/api/threads/' + thread.id + '/turn'), [])
    await page.getByText('Live', { exact: true }).waitFor()
    await overflow(page)
    await capture('active-trace')
    release()
    const settled = page.getByRole('region', { name: 'Settled Trace' })
    await settled.waitFor()
    assert.equal(await settled.getByRole('button', { name: /Turn completed/ }).getAttribute('aria-expanded'), 'false')
    assert.equal(await page.getByRole('region', { name: 'Active Trace' }).count(), 0)
    await settled.getByRole('button', { name: /Turn completed/ }).click()
    await settled.getByText('Native validation: Passed', { exact: true }).waitFor()
    await page.getByRole('button', { name: 'Publish', exact: true }).click()
    await page.getByRole('button', { name: 'Create Draft ' + review }).click()
    await page.getByText('Draft ' + review + ' published.', { exact: true }).waitFor()
    const link = page.getByRole('link', { name: review + ' #1' })
    assert.equal(await link.getAttribute('href'), host.gitURL + '/org/repo' + (mobile ? '/-/merge_requests/1' : '/pull/1'))
    const remote = execFileSync('git', ['-C', host.bare, 'rev-parse', 'refs/heads/' + thread.branchName], { encoding: 'utf8' }).trim()
    assert.equal(remote, execFileSync('git', ['-C', thread.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim())
    assert.equal(host.createCount, 1)
    await capture('publish')
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    const composer = page.getByLabel('Author prompt')
    await composer.fill('Unsent draft')
    if (mobile) {
      await page.getByRole('tab', { name: 'Inspector', exact: true }).click()
      await page.getByRole('tab', { name: 'Chat', exact: true }).click()
    } else {
      const splitter = page.getByRole('separator', { name: 'Resize Chat and Inspector' })
      const before = await splitter.getAttribute('aria-valuenow')
      await splitter.focus()
      await splitter.press('ArrowLeft')
      assert.notEqual(await splitter.getAttribute('aria-valuenow'), before)
      await page.getByRole('button', { name: 'Collapse sidebar' }).click()
      await page.getByRole('button', { name: 'Expand sidebar' }).click()
    }
    assert.equal(await composer.inputValue(), 'Unsent draft')
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    const settingsDialog = page.getByRole('dialog', { name: 'Settings', exact: true })
    await settingsDialog.getByRole('tab', { name: 'Role Profiles & Budgets' }).waitFor()
    await capture('settings')
    await settingsDialog.getByRole('tab', { name: 'Pi Credentials' }).click()
    await settingsDialog.getByText('No connected providers.').waitFor()
    await capture('credentials')
    await settingsDialog.getByRole('tab', { name: 'Appearance' }).click()
    await settingsDialog.getByRole('radio', { name: 'light', exact: true }).click()
    await page.locator('html:not(.dark)').waitFor()
    await settingsDialog.getByRole('radio', { name: 'dark', exact: true }).click()
    await page.locator('html.dark').waitFor()
    await settingsDialog.getByRole('radio', { name: 'system', exact: true }).click()
    await page.keyboard.press('Escape')
    await settingsDialog.waitFor({ state: 'hidden' })
    assert.equal(await composer.inputValue(), 'Unsent draft')
    await page.getByText('Live', { exact: true }).waitFor()
    await page.getByRole('button', { name: 'Thread settings' }).click()
    await page.getByRole('dialog', { name: 'Thread settings' }).getByRole('combobox', { name: 'Creative mode' }).waitFor()
    await capture('thread-settings')
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    assert.equal(await composer.inputValue(), 'Unsent draft')
    await page.goto(base + '/accounts?error=access_denied')
    await page.getByText('Connected Git Accounts', { exact: true }).waitFor()
    await page.getByRole('alert').waitFor()
    await capture('accounts')
    await context.clearCookies()
    await page.goto(base + '/login?error=access_denied')
    await page.getByRole('alert').waitFor()
    await capture('login')
    assert.deepEqual(outside, [])
    assert.deepEqual(errors, [])
  } catch (error) { throw new Error('UI proof failed: ' + String(error) + '\nWeb logs:\n' + logs, { cause: error }) }
  finally {
    release()
    await browser?.close()
    if (server.exitCode === null) { server.kill(); await once(server, 'exit') }
    await worker.close()
    saver.db.close()
    await db.shared.close()
  }
})
}
