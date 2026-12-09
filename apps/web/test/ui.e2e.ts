import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn, execFileSync } from 'node:child_process'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile, symlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, type Page } from 'playwright'
import { symmetricEncrypt } from 'better-auth/crypto'
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite'
import type { PiRunRequest, PiRuntimeProvider } from '@noveltea/engine'
import { openCurrentDeployment } from './current-schema-fixture'
import { StudioStore } from '../src/db/studio-store'
import { KyselySteeringStore } from '../src/db/steering-store'
import { createStudioAuth } from '../src/lib/auth.server'
import { StoryRepoManager } from '../src/lib/story-repo.server'
import { SettingsService } from '../src/lib/settings.server'
import { EmbeddedTurnService } from '../src/lib/embedded-turn-service.server'
import { PiVault } from '../src/lib/pi-credentials.server'
import { PublicationService } from '../src/lib/publication.server'
import { GitHosting } from '../src/lib/git-hosting.server'
import { GitConnectionService } from '../src/lib/git-connections.server'
import { workerFixture } from './worker-fixture'
import { gitHostFixture } from './git-host-fixture'
import { localModelFixture } from './local-model-fixture'

import { makePrerequisitesOnly, addUnboundMilestone } from './chronology-fixture'
import { openGeneralSettings, openWorkspaceNavigation, openArchivedRail, railAction } from './shell-fixture'

const artifacts = resolve('../../.local/ui-qa')
const record = (type: string, name: string, fields: string, body: string) =>
  `---\nschema: '0.1'\ntype: ${type}\nid: ${type}.${name}\ntitle: ${name}\nstatus: draft\ndecisions: []\n${fields}---\n${body}\n`
async function tool(request: PiRunRequest, name: string, args: Record<string, unknown> = {}) {
  const match = request.tools.find(candidate => candidate.name === name)
  assert.ok(match, 'Expected tool ' + name)
  return match.execute('scripted', args, undefined, undefined, {} as Parameters<typeof match.execute>[4])
}
const foundation = record('creative-direction', 'harbor',
  'premise: A watchkeeper races the tide.\ncentral_conflict: The fleet cannot see the fog bank.\ngenre: Mystery\ntone: Quiet tension\nplayer_experience: Warn the fleet.\nscope: One evening on the quay.\n', 'Mara keeps watch.')
  .replace('status: draft', 'status: proposed')
  .replace('decisions: []', 'decisions:\n  - id: setting\n    statement: Set on the harbor.\n    origin: user\n    authority: user-protected\n  - id: pace\n    statement: Balanced pacing.\n    origin: agent\n    authority: delegated\n  - id: tone\n    statement: Quiet tension.\n    origin: agent\n    authority: delegated')
type Step = (request: PiRunRequest) => Promise<unknown>
const dispatch = (objective: string, review = 'trivial', skill = 'nt-narrative-composition'): Step =>
  request => tool(request, 'dispatch_units', { units: [{ objective, skills: [skill], review }] })
const finish: Step = request => tool(request, 'complete_turn', { response: "Done." })
const pass: Step = request => tool(request, 'submit_review', { verdict: 'pass', summary: 'Works', blockers: [], dispositions: [], suggestions: [] })
const edit = (path: string, oldText: string, newText: string): Step =>
  request => tool(request, 'edit', { path, oldText, newText })
async function freePort() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  await new Promise<void>(resolve => server.close(() => resolve()))
  return address.port
}
async function rpcEndpoint(name: string) {
  // The build assigns a content-derived ID; resolve it from the production RPC registration.
  const dir = '.output/server/_ssr'
  for (const file of await readdir(dir)) {
    if (!file.includes('.functions-') || !file.endsWith('.mjs')) continue
    const match = new RegExp('id: "([^"]+)",\\s*name: "' + name + '"').exec(await readFile(join(dir, file), 'utf8'))
    if (match) return '/_serverFn/' + match[1]
  }
  throw new Error('Compiled ' + name + ' RPC not found; build Studio first')
}
async function overflow(page: Page) {
  const offenders = await page.locator('html, .chat, .transcript, .inspector, .story-inspector-body, .sidebar, [role="dialog"], [role="alertdialog"]').evaluateAll(elements =>
    elements.filter(el => el.clientWidth > 0 && el.scrollWidth > el.clientWidth)
      .map(el => ({ class: el.className, scroll: el.scrollWidth, client: el.clientWidth })))
  assert.deepEqual(offenders, [], 'Horizontal overflow')
}

// Shared workflow assertions: each production mode must exercise the same
// Graph controls/cross-links, history pagination, and real rendered camera.
async function graphWorkflow(page: Page, capture: (state: string) => Promise<void>, expectedText: string) {
  const node = page.locator('.react-flow__node[data-id="character.mara"]')
  await page.getByRole('button', { name: 'Focus in Graph: mara', exact: true }).click()
  await node.waitFor()
  await node.click()
  await page.getByRole('button', { name: 'Focus neighborhood' }).click()
  await page.getByRole('button', { name: 'Graph controls' }).click()
  await page.getByLabel('Graph scope').click()
  await page.getByRole('option', { name: 'Related', exact: true }).click()
  await node.waitFor()
  await page.locator('.react-flow__edge').first().waitFor({ state: 'attached' })
  await capture('graph')
  await node.click()
  await page.getByRole('button', { name: 'Open in Files' }).click()
  await page.getByText(expectedText, { exact: true }).waitFor()
  await page.getByText('YAML frontmatter', { exact: true }).waitFor()
}
async function historyWorkflow(page: Page, initial: string, capture: (state: string) => Promise<void>) {
  await page.getByRole('tab', { name: 'Diff', exact: true }).click()
  await page.getByRole('button', { name: 'Load older commits' }).click()
  await page.getByLabel('Diff revision').click()
  await page.getByRole('option', { name: new RegExp('^' + initial.slice(0, 8)) }).click()
  await page.getByText('+title: mara', { exact: true }).waitFor()
  await page.getByLabel('Diff layout').click()
  await page.getByRole('option', { name: 'Split', exact: true }).click()
  await capture('split-diff')
}
async function graphCamera(page: Page) {
  await page.getByRole('tab', { name: 'Outline', exact: true }).click()
  await page.getByRole('button', { name: 'Focus in Graph: mara', exact: true }).click()
  const viewport = page.locator('.react-flow__viewport')
  await viewport.waitFor({ state: 'attached' })
  await page.locator('.react-flow__node[data-id="character.mara"]').waitFor()
  await page.getByRole('button', { name: 'Zoom Out', exact: false }).click()
  await delay(350)
  const before = await viewport.evaluate(el => getComputedStyle(el).transform)
  return async () => {
    await page.locator('.react-flow__node[data-id="character.mara"].story-graph-node-verified').waitFor()
    await delay(350)
    assert.equal(await viewport.evaluate(el => getComputedStyle(el).transform), before, 'SSE revision update moved Graph camera')
  }
}

// Measure opaque semantic text/background pairs after Chromium converts OKLCH
// to sRGB. This checks the shared theme, not every possible interactive state.
async function auditContrast(page: Page, label: string) {
  const pairs = [
    ['foreground', 'background'], ['card-foreground', 'card'], ['popover-foreground', 'popover'],
    ['muted-foreground', 'background'], ['muted-foreground', 'card'], ['muted-foreground', 'muted'],
    ['accent-foreground', 'accent'], ['primary-foreground', 'primary'], ['secondary-foreground', 'secondary'],
    ['primary', 'background'], ['primary', 'card'], ['destructive', 'background'], ['destructive', 'card'],
    ['diff-added', 'diff-added-bg'], ['diff-removed', 'diff-removed-bg'],
    ['working', 'working-bg'], ['staged', 'staged-bg'], ['verified', 'verified-bg'],
  ]
  const results = await page.evaluate(pairs => {
    const style = getComputedStyle(document.documentElement)
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!
    const luminances: Record<string, number> = {}
    for (const token of new Set(pairs.flat())) {
      ctx.clearRect(0, 0, 1, 1)
      ctx.fillStyle = style.getPropertyValue('--' + token).trim()
      ctx.fillRect(0, 0, 1, 1)
      const pixel = ctx.getImageData(0, 0, 1, 1).data
      const linear = Array.from(pixel.slice(0, 3), channel => {
        const x = channel / 255
        return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
      })
      luminances[token] = 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!
    }
    return pairs.map(([fg, bg]) => {
      const a = luminances[fg!]!, b = luminances[bg!]!
      return { foreground: fg, background: bg, ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) }
    })
  }, pairs)
  await writeFile(join(artifacts, 'contrast-' + label + '.json'), JSON.stringify(results, null, 2) + '\n')
  assert.deepEqual(results.filter(pair => pair.ratio < 4.5), [], 'WCAG AA normal-text semantic color pairs')
}
// Milestone 2 audit: measure actual painted foreground/background colors of
// enabled controls and text in the visible screen, including portal ancestry
// and translucent backgrounds. Disabled controls are exempt from WCAG 1.4.3.
async function auditScreenContrast(page: Page, label: string, dialog: boolean) {
  await delay(220) // allow color transitions to settle after appearance changes
  const results = await page.evaluate(dialog => {
    const root = dialog ? document.querySelector('[role="dialog"]') : document.querySelector('main')
    if (!root) throw new Error('Missing audit screen')
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!
    const results: { text: string; ratio: number; minimum: number }[] = []
    for (const el of root.querySelectorAll('*')) {
      const value = Array.from(el.childNodes).filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent ?? '').join('').trim()
      if (!value || !el.getClientRects().length || el.closest(':disabled, [aria-disabled="true"], [data-disabled], [hidden], [aria-hidden="true"]')) continue
      const style = getComputedStyle(el)
      if (style.visibility !== 'visible' || style.display === 'none') continue
      const chain: Element[] = []
      let ancestor: Element | null = el
      while (ancestor) { chain.unshift(ancestor); ancestor = ancestor.parentElement }
      // Ignore decorative/inactive elements and non-solid imagery. All audited
      // Milestone 2 card/control backgrounds are ordinary CSS colors.
      if (chain.some(node => { const s = getComputedStyle(node); return Number(s.opacity) < 0.99 || s.backgroundImage !== 'none' })) continue
      ctx.fillStyle = '#fff'
      ctx.fillRect(0, 0, 1, 1)
      for (const node of chain) {
        ctx.fillStyle = getComputedStyle(node).backgroundColor
        ctx.fillRect(0, 0, 1, 1)
      }
      const bg = ctx.getImageData(0, 0, 1, 1).data
      ctx.fillStyle = style.color
      ctx.fillRect(0, 0, 1, 1)
      const fg = ctx.getImageData(0, 0, 1, 1).data
      const lum = [fg, bg].map(pixel => {
        const linear = Array.from(pixel.slice(0, 3), channel => { const x = channel / 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4 })
        return linear[0]! * 0.2126 + linear[1]! * 0.7152 + linear[2]! * 0.0722
      })
      const ratio = (Math.max(...lum) + 0.05) / (Math.min(...lum) + 0.05)
      const size = parseFloat(style.fontSize)
      const minimum = size >= 24 || (size >= 18.67 && Number(style.fontWeight) >= 700) ? 3 : 4.5
      results.push({ text: value.slice(0, 100), ratio, minimum })
    }
    return results
  }, dialog)
  assert.ok(results.length, 'Expected visible screen text to audit')
  await writeFile(join(artifacts, 'screen-contrast-' + label + '.json'), JSON.stringify(results, null, 2) + '\n')
  assert.deepEqual(results.filter(pair => pair.ratio < pair.minimum), [], 'Milestone 2 visible text contrast')
}

async function auditLegacyStyles() {
  const root = resolve('src')
  const css = await readFile(join(root, 'style.css'), 'utf8')
  const files = await readdir(root, { recursive: true })
  const source = (await Promise.all(files.filter(file => /\.tsx?$/.test(file)).map(file => readFile(join(root, file), 'utf8')))).join('\n')
  const classes = [...new Set([...css.replace(/\{[^{}]*\}/g, '').matchAll(/\.([a-zA-Z][\w-]*)/g)].map(match => match[1]!))]
  const dynamic = new Set(['story-graph-node-staged', 'story-graph-node-verified', 'story-graph-node-working'])
  const stale = classes.filter(name => !name.startsWith('react-flow') && !dynamic.has(name) && !source.includes(name))
  assert.deepEqual(stale, [], 'Unused shared class selectors')
  const retired = ['editor', 'staged-diff', 'author-card', 'turn-activity', 'settings-editor', 'activity-feedback', 'role-profiles', 'profile-fields', 'scope-options', 'specialized-scopes', 'recommended']
  for (const name of retired) assert.ok(!new RegExp('\\.' + name + '(?![\\w-])').test(css), 'Retired style: ' + name)
}
function assertOffline() {
  // Fail closed even when someone bypasses the package script.
  const links = JSON.parse(execFileSync('ip', ['-j', 'link'], { encoding: 'utf8' })) as { ifname: string }[]
  assert.deepEqual(links.map(link => link.ifname), ['lo'], 'Run test:ui inside the isolated network namespace')
  assert.equal(execFileSync('ip', ['route'], { encoding: 'utf8' }).trim(), '')
  assert.equal(execFileSync('ip', ['-6', 'route', 'show', 'default'], { encoding: 'utf8' }).trim(), '')
}

for (const mobile of [false, true]) {
const provider = mobile ? 'gitlab' : 'github'
const viewport = mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 }
const device = mobile ? 'mobile' : 'desktop'
const review = mobile ? 'Merge Request' : 'Pull Request'
test('offline production split Web (' + device + ', ' + provider + '): real worker Trace survives reload and publishes a verified Draft review', { timeout: 180_000 }, async t => {
  assertOffline()
  await auditLegacyStyles()
  const host = await gitHostFixture(true, {
    'characters/mara.md': record('character', 'mara', 'motivation: Bring the boats home.\n', 'Mara watches the harbr.'),
    'characters/ivo.md': record('character', 'ivo', 'motivation: Protect the fleet.\n', 'Ivo tends the lamp.'),
    'relationships/mara-ivo.md': record('relationship', 'mara-ivo', 'characters: [character.mara, character.ivo]\ninitial: wary\n', 'They watch together.'),
    'creative-direction/harbor.md': foundation.replace('status: proposed', 'status: approved'),
  }, true, 105)
  t.after(() => host.close())
  const root = await mkdtemp(join(tmpdir(), 'studio-ui-'))
  const dataDir = join(root, 'data')
  await mkdir(dataDir)
  await mkdir(artifacts, { recursive: true })
  t.after(() => rm(root, { recursive: true, force: true }))
  const base = 'http://127.0.0.1:' + await freePort()
  const config = { mode: 'oauth' as const, baseURL: base, secret: 'fixture-studio-secret-0123456789abcdef',
    providers: { [provider]: { clientId: 'fixture', clientSecret: 'fixture' } } }
  const db = await openCurrentDeployment(dataDir, join(root, 'git'))
  const saver = SqliteSaver.fromConnString(join(root, 'checkpoints.sqlite'))
  const ctx = await createStudioAuth(db.db, config).$context
  const user = await ctx.internalAdapter.createUser({ name: 'UI Author', email: 'ui@example.test', emailVerified: true }, { method: 'test' })
  const session = await ctx.internalAdapter.createSession(user.id, false)
  assert.ok(session)
  const cookie = encodeURIComponent(session.token + '.' + createHmac('sha256', config.secret).update(session.token).digest('base64'))
  const gitKey = randomBytes(32)
  const loginAccount = await ctx.internalAdapter.createAccount({ userId: user.id, providerId: provider, accountId: 'fixture-' + provider,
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
  let releaseFinish!: () => void
  const finishGate = new Promise<void>(resolve => { releaseFinish = resolve })
  const steps: Step[] = [
    dispatch('Fix typo'),
    async request => { entered(); await gate; await edit('characters/mara.md', 'harbr', 'harbor')(request) },
    async request => { await finishGate; await finish(request) },
  ]
  const runtime: PiRuntimeProvider = { async run(request) {
    const step = steps.shift()
    assert.ok(step, 'Unexpected scripted call: ' + request.role)
    await step(request)
    return { tokens: 7, costUsd: 0.01 }
  } }
  const turns = new EmbeddedTurnService(store, repos, settings, { runtime, checkpointer: saver,
    skillsDir: process.env.NOVELTEA_SKILLS_DIR ?? join(homedir(), 'dev/noveltea-skills/skills'),
    steeringStore: new KyselySteeringStore(db.shared), tracing: { enabled: false } })
  const providerFor = (kind: 'github' | 'gitlab') => host.providers[kind]
  const worker = await workerFixture({ store, repos, turns, inspector: turns.inspector,
    publication: new PublicationService(store, repos, turns, hosting, providerFor), vault }, hosting, providerFor, db.verify)
  // The web process needs flock for SQLite login coordination, but must not
  // have Git or the native Story tooling on PATH.
  const webBin = join(root, 'web-bin')
  await mkdir(webBin)
  await symlink(execFileSync('which', ['flock'], { encoding: 'utf8' }).trim(), join(webBin, 'flock'))
  const server = spawn(process.execPath, ['.output/server/index.mjs'], { env: {
    PATH: webBin, HOME: root, HOST: '127.0.0.1', PORT: new URL(base).port, STUDIO_DATA_DIR: dataDir,
    STUDIO_AUTH_MODE: 'oauth', BETTER_AUTH_URL: base, BETTER_AUTH_SECRET: config.secret,
    [provider.toUpperCase() + '_CLIENT_ID']: 'fixture', [provider.toUpperCase() + '_CLIENT_SECRET']: 'fixture',
    [provider.toUpperCase() + '_API_URL']: host.apiURL + (mobile ? '/api/v4' : ''), [provider.toUpperCase() + '_GIT_URL']: host.gitURL,
    NT_GIT_CREDENTIAL_KEY: gitKey.toString('base64'),
    NT_AGENT_RPC_URL: worker.url, NT_AGENT_RPC_TOKEN: worker.token,
    GITHUB_APP_SLUG: 'noveltea-fixture',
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
    const rpcRequests: string[] = []
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
    page.on('pageerror', error => errors.push(error.message))
    const failures: string[] = []
    page.on('response', response => { if (response.status() >= 400) failures.push(response.status() + ' ' + new URL(response.url()).pathname) })
    page.on('request', request => {
      const url = new URL(request.url())
      if (url.origin !== base && ['http:', 'https:'].includes(url.protocol)) outside.push(url.origin)
      if (request.method() === 'GET') requests.push(url.pathname)
      rpcRequests.push(url.pathname)
    })
    await page.addInitScript(() => localStorage.setItem('studio.appearance', 'system'))
    async function capture(state: string) {
      for (const theme of ['dark', 'light'] as const) {
        await page.emulateMedia({ colorScheme: theme })
        await page.locator(theme === 'dark' ? 'html.dark' : 'html:not(.dark)').waitFor()
        await overflow(page)
        if (state === 'empty') await auditContrast(page, 'split-' + device + '-' + theme)
        if (['publish', 'credentials', 'accounts', 'login'].includes(state)) await auditScreenContrast(page, device + '-' + theme + '-' + state, state === 'publish')
        await page.screenshot({ animations: 'disabled', path: join(artifacts, 'split-' + device + '-' + theme + '-' + state + '.png') })
      }
      await page.emulateMedia({ colorScheme: 'dark' })
    }
    await page.goto(base)
    await page.getByRole('heading', { name: 'Dashboard', exact: true }).waitFor()
    // No pre-seeded Git connection: first authenticated navigation must make
    // the existing provider grant usable for the real Add Repository flow.
    const authorization = await context.request.get(base + '/api/git-authorization')
    assert.equal(authorization.status(), 200)
    const { connections } = await authorization.json()
    assert.equal(connections.length, 1)
    const loginConnection = connections[0]
    assert.equal(loginConnection.loginAccountId, loginAccount.id)
    assert.equal(loginConnection.state, 'connected')
    assert.equal(loginConnection.authorizationSource, 'login')
    await capture('empty')
    await page.getByRole('button', { name: 'Account', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Settings', exact: true }).waitFor()
    await capture('account-menu')
    await page.keyboard.press('Escape')
    await page.getByRole('menu').waitFor({ state: 'hidden' })
    const remoteRequestsBeforeCatalog = host.requests.length
    await openWorkspaceNavigation(page)
    await page.getByRole('link', { name: 'Repositories', exact: true }).click()
    await page.getByText('No registered repositories.', { exact: false }).waitFor()
    assert.equal(host.requests.length, remoteRequestsBeforeCatalog, 'Registered catalog must not enumerate providers')
    await page.getByRole('link', { name: 'Add repository', exact: true }).click()
    await page.getByText('org/repo', { exact: true }).waitFor()
    if (!mobile) {
      const install = page.getByRole('link', { name: /Configure GitHub App access/ })
      assert.equal(await install.getAttribute('href'), 'https://github.com/apps/noveltea-fixture/installations/new')
      const beforeReturn = host.requests.filter(r => r.startsWith('/user/installations?')).length
      await page.goto(base + '/api/github/install/callback?installation_id=999&setup_action=update')
      await page.getByText('org/repo', { exact: true }).waitFor()
      assert.ok(host.requests.filter(r => r.startsWith('/user/installations?')).length > beforeReturn, 'Installation return must recheck provider access')
      assert.equal((await store.listRepositories(user.id, false)).length, 0, 'Untrusted installation return must not register a repository')
    }
    await page.getByRole('button', { name: 'Add', exact: true }).click()
    await page.getByRole('heading', { name: 'org/repo', exact: true }).waitFor()
    assert.equal((await store.listRepositories(user.id, false)).length, 1)
    assert.equal((await store.listStories(user.id)).length, 0)
    await page.getByText('Detected from record paths only · not validated', { exact: true }).waitFor()
    await page.getByRole('button', { name: 'Import', exact: true }).waitFor()
    const pinned = execFileSync('git', ['rev-parse', 'refs/heads/main'], { cwd: host.bare, encoding: 'utf8' }).trim()
    await page.getByText('Default branch: main · revision ' + pinned, { exact: true }).waitFor()
    await page.getByRole('button', { name: 'Browse directories' }).click()
    await page.getByRole('button', { name: 'story/', exact: true }).click()
    await page.getByRole('button', { name: 'characters/', exact: true }).waitFor()
    await page.getByRole('button', { name: 'Hide directory browser' }).click()
    await overflow(page)
    assert.equal(host.gitAuth.length, 0, 'Registration, discovery and directory browsing must not clone or fetch')
    assert.ok(host.requests.some(request => mobile ? request.includes('/repository/tree?') && request.includes(pinned) : request.includes('/git/trees/')))
    assert.ok(!host.requests.some(request => /\/(blobs|contents|files)\//.test(request)), 'Discovery must not download file contents')
    await page.getByRole('button', { name: 'Import', exact: true }).click()
    if (!mobile) await page.getByRole('link', { name: 'story', exact: true }).waitFor()
    await page.locator('.composer:not(:has([role="status"]))').waitFor()
    const [story] = await store.listStories(user.id)
    assert.ok(story)
    const [thread] = await store.listThreads(user.id, story.id)
    assert.ok(thread)
    const canonical = base + '/stories/' + story.id + '/' + thread.id
    await page.waitForURL(canonical)
    const catalog = await rpcEndpoint('getStoryCatalog')
    await page.getByLabel('Author prompt').fill('Fix the harbor typo')
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await page.getByText('Work unit: Fix typo', { exact: true }).waitFor()
    await writing
    if (!mobile) {
      const sidebar = page.getByRole('complementary', { name: 'Stories and Threads' })
      await sidebar.getByRole('link', { name: story.title, exact: true }).locator('[data-activity-status="active"]').waitFor()
      await sidebar.locator('a[href^=' + JSON.stringify(new URL(canonical).pathname) + ']').locator('[data-activity-status="active"]').waitFor()
    }
    await page.reload()
    await page.locator('.composer:not(:has([role="status"]))').waitFor()
    await page.getByText('Work unit: Fix typo', { exact: true }).waitFor()
    assert.equal(await page.getByRole('region', { name: 'Active Trace' }).count(), 1)
    assert.ok(requests.includes(catalog), 'Expected initial real catalog fetch')
    await delay(700)
    const from = requests.length
    await delay(3600)
    assert.deepEqual(requests.slice(from).filter(path => path === catalog || path === '/api/threads/' + thread.id + '/turn'), [])
    await page.locator('.composer:not(:has([role="status"]))').waitFor()
    await overflow(page)
    await capture('active-trace')
    // Record the actual rendered camera before a native revision change.
    if (mobile) await page.getByRole('tab', { name: 'Inspector', exact: true }).click()
    const assertCamera = await graphCamera(page)
    const beforeRevision = requests.length
    release()
    await assertCamera()
    if (mobile) await page.getByRole('tab', { name: 'Chat', exact: true }).click()
    await page.getByRole('region', { name: 'Active Trace' }).getByRole('button', { name: 'Checkpoint committed', exact: true }).waitFor()
    // A real revision-changing event must refresh the catalog, then the
    // subsequent planner barrier must remain quiet (no fallback polling).
    const committedSha = execFileSync('git', ['-C', thread.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    await page.getByRole('region', { name: 'Active Trace' }).getByRole('button', { name: 'Checkpoint committed', exact: true }).click()
    if (mobile) await page.getByRole('tab', { name: 'Inspector', exact: true }).click()
    await page.getByLabel('Committed revision · ' + committedSha.slice(0, 8), { exact: true }).waitFor()
    await page.getByText('Pinned trace', { exact: true }).waitFor()
    assert.ok(requests.slice(beforeRevision).includes(catalog), 'Revision change must refresh the catalog')
    await delay(700)
    const afterRevision = requests.length
    await delay(3600)
    assert.deepEqual(requests.slice(afterRevision).filter(path => path === catalog || path === '/api/threads/' + thread.id + '/turn'), [])
    if (mobile) await page.getByRole('tab', { name: 'Chat', exact: true }).click()
    await page.locator('.composer:not(:has([role="status"]))').waitFor()
    releaseFinish()
    const settled = page.getByRole('region', { name: 'Settled Trace' })
    await settled.waitFor()
    assert.equal(await settled.getByRole('button', { name: /Turn completed/ }).getAttribute('aria-expanded'), 'false')
    assert.equal(await page.getByRole('region', { name: 'Active Trace' }).count(), 0)
    await settled.getByRole('button', { name: /Turn completed/ }).click()
    await settled.getByText('Native validation: Passed', { exact: true }).waitFor()
    await capture('settled-trace')
    const composer = page.getByLabel('Author prompt')
    async function send(objective: string) {
      await composer.fill(objective)
      await page.getByRole('button', { name: 'Send', exact: true }).click()
    }
    async function inspectorTab(name: string) {
      if (mobile && !(await page.locator('#workspace-inspector').isVisible()))
        await page.getByRole('tab', { name: 'Inspector', exact: true }).click()
      await page.getByRole('tab', { name, exact: true }).click()
    }
    async function chatTab() {
      if (mobile && !(await page.locator('#workspace-chat').isVisible()))
        await page.getByRole('tab', { name: 'Chat', exact: true }).click()
    }
    async function completed(count: number) {
      await page.getByRole('region', { name: 'Settled Trace' }).getByRole('button', { name: /Turn completed/ }).nth(count - 1).waitFor()
    }
    // Verify native Outline, Explorer and Graph using the actual repository.
    await inspectorTab('Outline')
    await page.getByText('Native validation passed', { exact: true }).waitFor()
    const navigationRpcs = await Promise.all(['resolveWorkspace', 'enterThread'].map(rpcEndpoint))
    const accessedBefore = (await store.getThread(user.id, thread.id)).lastAccessedAt
    const navigationStart = rpcRequests.length
    await graphWorkflow(page, capture, 'Mara watches the harbor.')
    const fileUrl = page.url()
    assert.equal(new URL(fileUrl).searchParams.get('tab'), 'files')
    assert.equal(new URL(fileUrl).searchParams.get('record'), 'character.mara')
    await page.goBack()
    await page.waitForURL(url => url.searchParams.get('tab') === 'graph')
    await page.locator('.react-flow__node[data-id="character.mara"]').waitFor()
    await page.goForward()
    await page.waitForURL(fileUrl)
    await page.getByText('Mara watches the harbor.', { exact: true }).waitFor()
    assert.deepEqual(rpcRequests.slice(navigationStart).filter(path => navigationRpcs.includes(path)), [], 'Search history must not run the Thread loader or enterThread')
    assert.equal((await store.getThread(user.id, thread.id)).lastAccessedAt, accessedBefore)
    await capture('explorer')
    // Remote acquisition is shallow (#54). Only retained revisions can be
    // inspected without fetching unavailable upstream history.
    await inspectorTab('Diff')
    await page.getByLabel('Diff revision').click()
    await page.getByRole('option', { name: new RegExp('^' + committedSha.slice(0, 8)) }).click()
    await page.getByText('+Mara watches the harbor.', { exact: true }).waitFor()
    await page.getByLabel('Diff layout').click()
    await page.getByRole('option', { name: 'Split', exact: true }).click()
    await capture('split-diff')
    await inspectorTab('Outline')
    await chatTab()
    steps.push(dispatch('Change protected setting'), edit('creative-direction/harbor.md', 'Set on the harbor.', 'Set in the mountains.'), finish)
    await send('Change the protected setting')
    const author = page.getByRole('region', { name: 'Author interaction' })
    await author.getByText('Protected canon approval', { exact: true }).waitFor()
    await capture('protected-approval')
    await author.getByRole('button', { name: /Inspect staged diff/ }).click()
    await page.getByText('+    statement: Set in the mountains.', { exact: true }).waitFor()
    await page.getByLabel('Diff layout').click()
    await page.getByRole('option', { name: 'Split', exact: true }).click()
    await page.getByText('+    statement: Set in the mountains.', { exact: true }).waitFor()
    await capture('split-diff')
    await chatTab()
    await author.getByRole('button', { name: 'Approve Protected canon changes' }).click()
    await completed(2)
    assert.match(execFileSync('git', ['-C', thread.worktreePath, 'show', 'HEAD:story/creative-direction/harbor.md'], { encoding: 'utf8' }), /Set in the mountains/)
    // A new provider default must not redirect an existing Thread's Publication.
    execFileSync('git', ['-C', host.bare, 'update-ref', 'refs/heads/release', pinned])
    host.setDefaultBranch('release')
    await page.getByRole('button', { name: 'Publish', exact: true }).click()
    await page.getByText('Target: main', { exact: true }).waitFor()
    const confirm = page.getByRole('checkbox', { name: /explicitly confirm these Protected canon changes/ })
    await confirm.waitFor()
    assert.equal(await page.getByRole('button', { name: 'Create Draft ' + review }).isEnabled(), false)
    await confirm.check()
    await page.getByRole('button', { name: 'Create Draft ' + review }).click()
    await page.getByText('Draft ' + review + ' published.', { exact: true }).waitFor()
    const link = page.getByRole('link', { name: review + ' #1' })
    assert.equal(await link.getAttribute('href'), host.gitURL + '/org/repo' + (mobile ? '/-/merge_requests/1' : '/pull/1'))
    const remote = execFileSync('git', ['-C', host.bare, 'rev-parse', 'refs/heads/' + thread.branchName], { encoding: 'utf8' }).trim()
    assert.equal(remote, execFileSync('git', ['-C', thread.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim())
    assert.equal(host.createCount, 1)
    assert.equal(host.reviews.get(provider + ':' + thread.branchName)?.target, 'main')
    host.setDefaultBranch('main')
    await capture('publish')
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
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
    await openGeneralSettings(page)
    const settingsDialog = page.getByRole('main', { name: 'Settings', exact: true })
    await settingsDialog.getByRole('tab', { name: 'Role Profiles & Budgets' }).waitFor()
    await capture('settings')
    await settingsDialog.getByRole('button', { name: 'Delete profile' }).first().click()
    await settingsDialog.getByRole('button', { name: 'Save settings' }).click()
    await settingsDialog.getByText(/Assign a Role profile to/).waitFor()
    await settingsDialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await settingsDialog.waitFor({ state: 'hidden' })
    assert.equal(await composer.inputValue(), 'Unsent draft')
    await openGeneralSettings(page)
    await settingsDialog.getByLabel('Model calls', { exact: true }).fill('100')
    await settingsDialog.getByRole('button', { name: 'Save settings' }).click()
    await page.getByText('Settings saved.', { exact: true }).waitFor()
    await page.getByRole('link', { name: 'Back to workspace' }).click()
    await settingsDialog.waitFor({ state: 'hidden' })
    await openGeneralSettings(page)
    await settingsDialog.getByLabel('Model calls', { exact: true }).fill('')
    await settingsDialog.getByRole('button', { name: 'Save settings' }).click()
    await page.getByText('Settings saved.', { exact: true }).waitFor()
    await page.getByRole('link', { name: 'Back to workspace' }).click()
    await settingsDialog.waitFor({ state: 'hidden' })
    await openGeneralSettings(page)
    const rolesTab = settingsDialog.getByRole('tab', { name: 'Role Profiles & Budgets' })
    await rolesTab.focus()
    await settingsDialog.getByRole('tab', { name: 'Model connections' }).click()
    await settingsDialog.getByRole('tab', { name: 'Model connections' }).waitFor()
    assert.equal(await settingsDialog.getByRole('tab', { name: 'Model connections' }).getAttribute('aria-selected'), 'true')
    await settingsDialog.getByText('No connected providers.').waitFor()
    await capture('credentials')
    await settingsDialog.getByRole('tab', { name: 'Appearance' }).click()
    await settingsDialog.getByRole('radio', { name: 'light', exact: true }).click()
    await page.locator('html:not(.dark)').waitFor()
    await settingsDialog.getByRole('radio', { name: 'dark', exact: true }).click()
    await page.locator('html.dark').waitFor()
    await settingsDialog.getByRole('radio', { name: 'system', exact: true }).click()
    await page.getByRole('link', { name: 'Back to workspace' }).click()
    await settingsDialog.waitFor({ state: 'hidden' })
    assert.equal(await composer.inputValue(), 'Unsent draft')
    await page.locator('.composer:not(:has([role="status"]))').waitFor()
    const settingsStreams = requests.filter(path => path.endsWith('/events')).length
    await page.getByRole('button', { name: 'Thread settings' }).click()
    await page.getByRole('dialog', { name: 'Thread settings' }).getByRole('combobox', { name: 'Creative mode' }).waitFor()
    await capture('thread-settings')
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    assert.equal(await composer.inputValue(), 'Unsent draft')
    assert.equal(requests.filter(path => path.endsWith('/events')).length, settingsStreams, 'Settings must preserve existing SSE stream')
    // Budget and active controls use the real worker, with barriers rather than timing guesses.
    await page.getByRole('button', { name: 'Thread settings' }).click()
    const threadSettings = page.getByRole('dialog', { name: 'Thread settings' })
    await threadSettings.getByLabel('Model calls', { exact: true }).fill('2')
    await threadSettings.getByRole('button', { name: 'Save Thread settings' }).click()
    await threadSettings.waitFor({ state: 'hidden' })
    assert.equal(await composer.inputValue(), 'Unsent draft')
    steps.push(dispatch('Polish character'), edit('characters/mara.md', 'watches', 'scans'), finish)
    await send('Polish character')
    await author.getByText('Budget pause', { exact: true }).waitFor()
    await capture('budget-pause')
    assert.equal(await author.getByRole('button', { name: 'Resume Turn' }).isEnabled(), false)
    await author.getByLabel(/Model calls/).fill('4')
    await author.getByRole('button', { name: 'Resume Turn' }).click()
    await completed(3)
    await page.getByRole('button', { name: 'Thread settings' }).click()
    await threadSettings.getByRole('button', { name: 'Reset overrides' }).click()
    await threadSettings.getByRole('button', { name: 'Save Thread settings' }).click()
    await threadSettings.waitFor({ state: 'hidden' })
    let releasePause!: () => void
    const pauseGate = new Promise<void>(resolve => { releasePause = resolve })
    t.after(releasePause)
    steps.push(dispatch('Steerable edit'), async request => {
      await edit('characters/mara.md', 'scans', 'surveys')(request)
      await Promise.race([pauseGate, new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }))])
    }, async request => { assert.match(request.prompt, /Keep the lamp dark/); await finish(request) })
    await send('Steerable edit')
    await page.getByText('Work unit: Steerable edit', { exact: true }).waitFor()
    await page.getByLabel('Steering', { exact: true }).fill('Keep the lamp dark')
    await page.getByRole('button', { name: 'Send Steering' }).click()
    await page.locator('.composer').getByRole('button', { name: 'Pause', exact: true }).click()
    releasePause()
    await author.getByText('Turn pause', { exact: true }).waitFor()
    await author.getByRole('button', { name: 'Resume Turn' }).click()
    await completed(4)
    assert.equal((await store.listSteering(user.id, thread.id)).at(-1)?.status, 'delivered')
    const beforeCancel = execFileSync('git', ['-C', thread.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    steps.push(dispatch('Cancel edit'), async request => {
      await edit('characters/mara.md', 'surveys', 'unfinished')(request)
      if (!request.signal.aborted) await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }))
    })
    await send('Cancel edit')
    await page.getByText('Work unit: Cancel edit', { exact: true }).waitFor()
    await page.locator('.composer').getByRole('button', { name: 'Cancel Turn' }).click()
    const cancellation = page.getByRole('alertdialog', { name: 'Confirm cancellation' })
    await cancellation.getByRole('button', { name: 'Confirm Cancel' }).click()
    await page.getByRole('region', { name: 'Settled Trace' }).getByRole('button', { name: /Turn cancelled/ }).waitFor()
    assert.equal(execFileSync('git', ['-C', thread.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), beforeCancel)
    if (!mobile) {
      // Existing conversation and Inspector content must remain independently
      // scrollable under a short desktop viewport, without page scrolling.
      await page.setViewportSize({ width: viewport.width, height: 420 })
      await inspectorTab('History')
      for (const selector of ['.transcript', '.inspector-content:not([hidden])']) {
        const pane = page.locator(selector)
        await page.waitForFunction(selector => {
          const el = document.querySelector(selector)
          return !!el && el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY)
        }, selector)
        assert.ok(await pane.evaluate(el => { el.scrollTop = el.scrollHeight; return el.scrollTop }) > 0, selector + ' must scroll')
      }
      assert.equal(await page.evaluate(() => document.documentElement.scrollTop), 0)
      await page.setViewportSize(viewport)
    }
    // Managed Story: real discovery, selective Foundation protection and historical rewind/fork.
    async function navigation(name: string) {
      await openWorkspaceNavigation(page)
      await page.getByRole(name === 'New Story' || name === 'New Thread' ? 'button' : 'link', { name, exact: true }).click()
    }
    await navigation('New Story')
    await page.getByLabel('Title', { exact: true }).fill('Foundation Story')
    await page.getByRole('button', { name: 'Create', exact: true }).click()
    await page.locator('.chat-header').getByText('Foundation Story', { exact: true }).waitFor()
    await page.locator('.composer:not(:has([role="status"]))').waitFor()
    const managed = (await store.listStories(user.id)).find(item => item.title === 'Foundation Story')!
    const [main] = await store.listThreads(user.id, managed.id)
    const managedKey = { ownerId: user.id, threadId: main!.id }
    let releaseDiscovery!: () => void
    const discoveryGate = new Promise<void>(resolve => { releaseDiscovery = resolve })
    t.after(releaseDiscovery)
    steps.push(
      async request => { await discoveryGate; await tool(request, 'ask_author', { questions: [{ id: 'setting', prompt: 'Where?', options: [], allowFreeText: true, allowDelegation: true }] }) },
      dispatch('Draft Creative Direction', 'standard', 'nt-story-discovery'),
      request => tool(request, 'write', { path: 'creative-direction/harbor.md', content: foundation }),
      pass, finish,
    )
    await send('Develop the harbor Story')
    try {
      if (!mobile) {
        const sidebar = page.getByRole('complementary', { name: 'Stories and Threads' })
        const runningStory = sidebar.getByRole('link', { name: managed.title, exact: true })
        await runningStory.locator('[data-activity-status="active"]').waitFor()
        const streamCount = requests.filter(path => path === '/api/dashboard/stream').length
        await navigation(story.title)
        await page.locator('.chat-header').getByText(story.title, { exact: true }).waitFor()
        // The active Story must remain visible from another Story's workspace.
        await runningStory.locator('[data-activity-status="active"]').waitFor()
        await sidebar.locator('a[href^=' + JSON.stringify('/stories/' + managed.id + '/' + main!.id) + ']').locator('[data-activity-status="active"]').waitFor()
        assert.equal(await sidebar.locator('a[href^=' + JSON.stringify(new URL(canonical).pathname) + ']').locator('[data-activity-status]').count(), 0)
        await navigation(managed.title)
        await page.locator('.chat-header').getByText(managed.title, { exact: true }).waitFor()
        await sidebar.locator('a[href^=' + JSON.stringify('/stories/' + managed.id + '/' + main!.id) + ']').locator('[data-activity-status="active"]').waitFor()
        assert.equal(requests.filter(path => path === '/api/dashboard/stream').length, streamCount, 'Story navigation must reuse the owner stream')
      }
    } finally { releaseDiscovery() }
    await author.getByText('Question set', { exact: true }).waitFor()
    if (!mobile) {
      const sidebar = page.getByRole('complementary', { name: 'Stories and Threads' })
      await sidebar.getByRole('link', { name: managed.title, exact: true }).locator('[data-activity-status="paused"]').waitFor()
      await sidebar.locator('a[href^=' + JSON.stringify('/stories/' + managed.id + '/' + main!.id) + ']').locator('[data-activity-status="paused"]').waitFor()
    }
    const dashboard = await page.context().newPage()
    try {
      await dashboard.goto(base)
      const attention = dashboard.getByRole('region', { name: 'Needs attention' })
      const action = attention.getByRole('link', { name: /Answer Author questions/ })
      await action.waitFor()
      assert.equal(await action.getAttribute('href'), '/stories/' + managed.id + '/' + main!.id)
      await dashboard.getByRole('region', { name: 'Recent Threads' }).getByText('Last opened', { exact: false }).first().waitFor()
      await action.click()
      await dashboard.getByText('Question set', { exact: true }).waitFor()
    } finally { await dashboard.close() }
    const answer = author.getByRole('textbox', { name: /Where\?\s*Your answer/ })
    await answer.fill('Harbor')
    if (mobile) {
      await inspectorTab('Outline')
      await chatTab()
      assert.equal(await answer.inputValue(), 'Harbor')
    }
    await capture('question')
    await author.getByRole('button', { name: 'Submit answers' }).click()
    await author.getByText('Foundation approval', { exact: true }).waitFor()
    const staged = (await turns.inspectThread(managedKey, false)).inspection!
    await author.getByRole('checkbox', { name: 'Balanced pacing.' }).check()
    await capture('foundation')
    await author.getByRole('button', { name: 'Approve selected decisions' }).click()
    await completed(1)
    const originalSha = (await turns.inspectThread(managedKey, false)).inspection!.commitSha
    const gitManaged = (...args: string[]) => execFileSync('git', ['-C', main!.worktreePath, ...args], { encoding: 'utf8' }).trim()
    assert.match(gitManaged('show', 'HEAD:story/creative-direction/harbor.md'), /id: pace\s+statement: Balanced pacing\.\s+origin: agent\s+authority: user-protected/)
    await inspectorTab('History')
    const pauseCheckpoint = page.getByRole('article', { name: 'Checkpoint ' + staged.checkpointId })
    assert.ok(staged.draftSha)
    await pauseCheckpoint.getByRole('button', { name: 'Read draft', exact: true }).click()
    await page.waitForURL(url => url.searchParams.get('tab') === 'read' && url.searchParams.get('rev') === staged.draftSha)
    await page.getByLabel('Staged draft · ' + staged.draftSha.slice(0, 8), { exact: true }).waitFor()
    await page.getByText('No Events or authored scenes yet.', { exact: true }).waitFor()
    await page.goBack()
    await pauseCheckpoint.getByRole('button', { name: 'Rewind', exact: true }).click()
    const rewind = page.getByRole('dialog', { name: 'Rewind Thread' })
    await rewind.getByRole('checkbox', { name: 'Quiet tension.' }).check()
    // Foundation clearance is already present at the rewound approval checkpoint.
    steps.push(finish)
    await rewind.getByRole('button', { name: 'Approve selected decisions' }).click()
    await rewind.waitFor({ state: 'hidden' })
    await chatTab()
    await completed(2)
    assert.notEqual(gitManaged('rev-parse', 'HEAD'), originalSha)
    assert.match(gitManaged('show', 'HEAD:story/creative-direction/harbor.md'), /id: tone\s+statement: Quiet tension\.\s+origin: agent\s+authority: user-protected/)
    await inspectorTab('History')
    await pauseCheckpoint.getByRole('button', { name: 'Fork', exact: true }).click()
    const fork = page.getByRole('dialog', { name: 'Fork Thread' })
    await fork.getByLabel('Thread title').fill('Alternate Foundation')
    await fork.getByRole('button', { name: 'Create fork' }).click()
    await fork.waitFor({ state: 'hidden' })
    await chatTab()
    await page.locator('.chat-header').getByText('Alternate Foundation', { exact: true }).waitFor()
    const forkUrl = new URL(page.url())
    assert.match(forkUrl.pathname, /^\/stories\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/)
    const [forkStoryId, forkThreadId] = forkUrl.pathname.split('/').slice(2)
    assert.equal((await store.getThread(user.id, forkThreadId!)).storyId, forkStoryId)
    await inspectorTab('History')
    await page.getByText('Fork ancestry', { exact: true }).waitFor()
    await capture('timeline')
    assert.equal(steps.length, 0)
    await chatTab()
    await navigation('story')
    await page.locator('.chat-header').getByText('story', { exact: true }).waitFor()
    await openWorkspaceNavigation(page)
    await page.getByRole('button', { name: 'New Thread for ' + story.title, exact: true }).click()
    await page.getByLabel('Title', { exact: true }).fill('Scratch')
    await page.getByRole('button', { name: 'Create', exact: true }).click()
    await page.locator('.chat-header').getByText('Scratch', { exact: true }).waitFor()
    await openWorkspaceNavigation(page)
    await page.locator('a[href^=' + JSON.stringify(new URL(canonical).pathname) + ']').click()
    await page.locator('.chat-header').getByText('Main', { exact: true }).waitFor()
    await inspectorTab('Outline')
    await inspectorTab('Graph')
    await page.getByRole('tab', { name: 'Files', exact: true }).click()
    await page.getByRole('button', { name: 'mara.md', exact: false }).click()
    const mainFileUrl = page.url()
    await navigation('Scratch')
    await chatTab()
    await page.locator('.chat-header').getByText('Scratch', { exact: true }).waitFor()
    assert.equal(new URL(page.url()).searchParams.get('tab'), 'files')
    assert.equal(new URL(page.url()).searchParams.get('file'), null)
    assert.equal(new URL(page.url()).searchParams.get('record'), null)
    await page.locator('.chat-header').getByText('Scratch', { exact: true }).waitFor()
    const scratchURL = page.url()
    assert.notEqual(scratchURL, canonical)
    await page.goBack()
    await page.waitForURL(mainFileUrl)
    // The restored explicit Inspector entry must reveal its file, even
    // when Back crosses Thread boundaries while Chat was active.
    await page.locator('#workspace-inspector').getByRole('navigation', { name: 'File breadcrumb' }).getByText('characters / mara.md').waitFor()
    await chatTab()
    await page.locator('.chat-header').getByText('Main', { exact: true }).waitFor()
    await page.goForward()
    await page.waitForURL(scratchURL)
    await page.locator('.chat-header').getByText('Scratch', { exact: true }).waitFor()
    // A separate browser context with its own session and no local storage must
    // resolve the Story-only bookmark from the persisted last-access timestamp.
    const secondDevice = await browser.newContext({ viewport })
    try {
      const other = await secondDevice.newPage()
      await other.goto(scratchURL)
      await other.waitForURL(url => url.pathname === '/login' && url.searchParams.get('returnTo') === new URL(scratchURL).pathname)
      const secondSession = await ctx.internalAdapter.createSession(user.id, false)
      assert.ok(secondSession)
      const secondCookie = encodeURIComponent(secondSession.token + '.' + createHmac('sha256', config.secret).update(secondSession.token).digest('base64'))
      await secondDevice.addCookies([{ name: ctx.authCookies.sessionToken.name, value: secondCookie, url: base }])
      await other.reload()
      await other.waitForURL(url => url.pathname === new URL(scratchURL).pathname)
      await other.goto(base + '/stories/' + story.id)
      await other.waitForURL(url => url.pathname === new URL(scratchURL).pathname)
      await other.locator('.chat-header').getByText('Scratch', { exact: true }).waitFor()
      await other.goto(base + '/stories/' + story.id + '/' + randomUUID())
      await other.getByText('Thread not found or inaccessible in this Story.', { exact: false }).waitFor()
    } finally { await secondDevice.close() }
    await railAction(page, 'Thread', 'Scratch', 'Rename')
    await page.getByLabel('Title', { exact: true }).fill('Temporary')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await page.locator('.chat-header').getByText('Temporary', { exact: true }).waitFor()
    await page.getByRole('dialog', { name: 'Rename Thread' }).waitFor({ state: 'hidden' })
    await railAction(page, 'Thread', 'Temporary', 'Delete')
    const confirmDelete = page.getByRole('alertdialog', { name: 'Delete Temporary?' })
    await confirmDelete.waitFor()
    await page.keyboard.press('Escape')
    await page.getByRole('alertdialog').waitFor({ state: 'hidden' })
    if (!mobile) await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Thread actions for Temporary')
    await railAction(page, 'Thread', 'Temporary', 'Delete')
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete Thread' }).click()
    await page.locator('.chat-header').getByText('Main', { exact: true }).waitFor()
    await openWorkspaceNavigation(page)
    await page.getByRole('button', { name: 'New Thread for ' + story.title, exact: true }).click()
    await page.getByLabel('Title', { exact: true }).fill('Archive me')
    await page.getByRole('button', { name: 'Create', exact: true }).click()
    await page.locator('.chat-header').getByText('Archive me', { exact: true }).waitFor()
    await railAction(page, 'Thread', 'Archive me', 'Archive')
    await page.locator('.chat-header').getByText('Main', { exact: true }).waitFor()
    // Publish a new, structurally safe but narratively invalid candidate into
    // the fixture remote. Discovery must still inspect only tree metadata.
    const gitSource = (...args: string[]) => execFileSync('git', ['-C', host.source, ...args], { encoding: 'utf8' }).trim()
    const gitRemote = (...args: string[]) => execFileSync('git', ['-C', host.bare, ...args], { encoding: 'utf8' }).trim()
    await mkdir(join(host.source, 'nested/broken/characters'), { recursive: true })
    await writeFile(join(host.source, 'nested/broken/characters/broken.md'), '---\ninvalid: [\n---\n')
    await mkdir(join(host.source, 'occupied'), { recursive: true })
    await writeFile(join(host.source, 'occupied/readme.txt'), 'Unrelated file')
    gitSource('add', 'nested', 'occupied')
    gitSource('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'Nested invalid Story')
    gitSource('push', host.bare, 'main')
    const nextTip = gitRemote('rev-parse', 'refs/heads/main')
    const gitRequestsBeforeDiscovery = host.gitAuth.length
    const repositoryURL = base + '/repos/' + story.repositoryId
    await page.goto(repositoryURL)
    await page.getByText('nested/broken', { exact: true }).waitFor()
    assert.equal(host.gitAuth.length, gitRequestsBeforeDiscovery)
    await page.getByRole('button', { name: 'Import', exact: true }).click()
    await page.getByText('Story imported. Review native validation diagnostics and repair the Story in its Main Thread.', { exact: true }).waitFor()
    await page.getByRole('link', { name: 'Open imported Story' }).click()
    const imported = (await store.listStories(user.id)).find(s => s.storySubdir === 'nested/broken')
    assert.ok(imported)
    await page.waitForURL(url => url.pathname.startsWith('/stories/' + imported.id + '/'))
    await page.locator('.composer:not(:has([role="status"]))').waitFor()
    await page.goto(repositoryURL)
    await page.getByRole('button', { name: 'New Story', exact: true }).click()
    const createStoryDialog = page.getByRole('dialog', { name: 'New Story' })
    await createStoryDialog.getByLabel('Title').fill('Fresh Story')
    await createStoryDialog.getByLabel('Story subdirectory').fill('occupied')
    await createStoryDialog.getByRole('button', { name: 'Create', exact: true }).click()
    await createStoryDialog.getByText(/contains unrelated files/).waitFor()
    assert.equal(gitRemote('rev-parse', 'refs/heads/main'), nextTip)
    await createStoryDialog.getByLabel('Story subdirectory').fill('nested/fresh')
    await createStoryDialog.getByRole('button', { name: 'Create', exact: true }).click()
    await page.locator('.chat-header').getByText('Fresh Story', { exact: true }).waitFor()
    const fresh = (await store.listStories(user.id)).find(s => s.storySubdir === 'nested/fresh')
    assert.ok(fresh?.initializationSha)
    assert.equal(gitRemote('rev-parse', 'refs/heads/main'), nextTip)
    // Seed a second independently authorized identity at the approved service
    // seam; all rebinding and disconnection actions below use the real UI/API.
    const gitConnections = new GitConnectionService(db.shared, gitKey, async () => { throw new Error('Unexpected token refresh') })
    const independent = await gitConnections.authorizeIndependent(user.id, provider, { id: 'fixture-work', name: 'Work identity' }, {
      accessToken: host.token, refreshToken: null, tokenType: 'bearer', scope: null, accessExpiresAt: null, refreshExpiresAt: null,
    })
    await page.goto(repositoryURL)
    await page.getByLabel('Git identity').selectOption(independent.id)
    await page.getByRole('button', { name: 'Rebind', exact: true }).click()
    await page.getByRole('button', { name: 'Rebind', exact: true }).waitFor()
    await page.waitForFunction(() => Array.from(document.querySelectorAll('button')).some(b => b.textContent === 'Refresh metadata' && !b.disabled) && Array.from(document.querySelectorAll('button')).some(b => b.textContent === 'Rebind' && b.disabled))
    assert.equal((await store.getRepository(user.id, story.repositoryId))?.connectionId, independent.id)
    await page.getByRole('link', { name: 'Git connections', exact: true }).click()
    await page.getByText('Work identity (fixture-work)', { exact: false }).first().waitFor()
    const workIdentity = page.locator('div.border-b').filter({ has: page.getByText('Work identity (fixture-work)', { exact: false }) }).filter({ has: page.getByRole('button', { name: 'Disconnect Git' }) })
    await workIdentity.getByRole('button', { name: 'Disconnect Git' }).click()
    await page.getByText('Disconnected', { exact: true }).waitFor()
    await page.getByRole('tab', { name: 'Login methods' }).click()
    await page.getByText('At least one login method must remain.', { exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: 'Remove login' }).isEnabled(), false)
    await page.goto(canonical)
    await page.locator('.chat-header').getByText('Main', { exact: true }).waitFor()
    await page.locator('.composer:not(:has([role="status"]))').waitFor()
    await page.goto(repositoryURL)
    await page.getByText('Unavailable bound connection', { exact: true }).waitFor({ state: 'attached' })
    await page.getByLabel('Git identity').selectOption(loginConnection.id)
    await page.getByRole('button', { name: 'Rebind', exact: true }).click()
    await page.waitForFunction(() => Array.from(document.querySelectorAll('button')).some(b => b.textContent === 'Refresh metadata' && !b.disabled) && Array.from(document.querySelectorAll('button')).some(b => b.textContent === 'Rebind' && b.disabled))
    assert.equal((await store.getRepository(user.id, story.repositoryId))?.connectionId, loginConnection.id)
    await page.getByRole('button', { name: 'Delete Repository', exact: true }).click()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete Repository' }).click()
    await page.waitForURL(base + '/repos')
    assert.equal(gitRemote('rev-parse', 'refs/heads/main'), nextTip, 'Catalog deletion must not mutate external Git')
    // Reuse only the disposable host fixture as an empty remote. No live
    // provider writes occur, and the deleted registration/cache is not reused.
    for (const ref of gitRemote('for-each-ref', '--format=%(refname)').split('\n').filter(Boolean)) gitRemote('update-ref', '-d', ref)
    await page.getByRole('link', { name: 'Add repository', exact: true }).click()
    await page.getByRole('button', { name: 'Add', exact: true }).click()
    await page.getByRole('heading', { name: 'org/repo', exact: true }).waitFor()
    await page.getByRole('button', { name: 'New Story', exact: true }).click()
    await createStoryDialog.getByLabel('Title').fill('Bootstrap Story')
    await createStoryDialog.getByRole('button', { name: 'Create', exact: true }).click()
    await createStoryDialog.getByRole('alert').waitFor()
    assert.equal(gitRemote('for-each-ref', '--format=%(refname)'), '')
    await createStoryDialog.getByRole('checkbox', { name: /authorize one neutral initial commit/ }).check()
    await createStoryDialog.getByRole('button', { name: 'Create', exact: true }).click()
    await page.locator('.chat-header').getByText('Bootstrap Story', { exact: true }).waitFor()
    assert.equal(gitRemote('ls-tree', '-r', 'refs/heads/main'), '')
    const bootstrapped = (await store.listStories(user.id)).find(s => s.title === 'Bootstrap Story')
    assert.ok(bootstrapped?.initializationSha)
    assert.notEqual(bootstrapped.initializationSha, gitRemote('rev-parse', 'refs/heads/main'))
    await page.goto(base + '/accounts?error=access_denied')
    await page.getByRole('tab', { name: 'Git connections' }).waitFor()
    await page.getByRole('alert').waitFor()
    await capture('accounts')
    await context.clearCookies()
    await page.goto(base + '/login?error=access_denied')
    await page.getByRole('alert').waitFor()
    await capture('login')
    assert.deepEqual(outside, [])
    assert.deepEqual(errors, [], JSON.stringify(failures))
  } catch (error) { throw new Error('UI proof failed: ' + String(error) + '\nWeb logs:\n' + logs, { cause: error }) }
  finally {
    release()
    releaseFinish()
    await browser?.close()
    if (server.exitCode === null && server.signalCode === null) { const exited = once(server, 'exit'); server.kill(); await exited }
    await worker.close()
    saver.db.close()
    await db.shared.close()
  }
})
}

// Local mode boots the unmodified embedded production Web with a scripted
// OpenAI-compatible model endpoint configured via the standard Pi models.json.
for (const mobile of [false, true]) {
  const device = mobile ? 'mobile' : 'desktop'
  test('offline local Web (' + device + '): lifecycle, native Inspector and Settings', { timeout: 90_000 }, async t => {
    assertOffline()
    const root = await mkdtemp(join(tmpdir(), 'studio-ui-local-'))
    const source = join(root, 'repo')
    const model = await localModelFixture(join(root, 'pi'))
    const releases: (() => void)[] = []
    t.after(async () => { for (const release of releases) release(); await model.close() })
    await mkdir(join(source, 'story', 'characters'), { recursive: true })
    await mkdir(join(source, 'story', 'relationships'), { recursive: true })
    await mkdir(join(source, 'story', 'creative-direction'), { recursive: true })
    await writeFile(join(source, 'story/creative-direction/harbor.md'), foundation.replace('status: proposed', 'status: approved'))
    await mkdir(artifacts, { recursive: true })
    const git = (...args: string[]) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8' }).trim()
    git('init', '-qb', 'main')
    git('config', 'user.name', 'UI Test')
    git('config', 'user.email', 'ui@example.test')
    await writeFile(join(source, 'story/characters/mara.md'), record('character', 'mara', 'motivation: Keep watch.\n', 'Mara watches the harbor.\n\n<script>throw new Error("unsafe")</script>\n\n![Remote image](https://invalid.example/image.png)'))
    await writeFile(join(source, 'story/characters/ivo.md'), record('character', 'ivo', 'motivation: Protect the fleet.\n', 'Ivo tends the lamp.'))
    await writeFile(join(source, 'story/relationships/mara-ivo.md'), record('relationship', 'mara-ivo', 'characters: [character.mara, character.ivo]\ninitial: wary\n', 'They watch together.'))
    git('add', '.')
    git('commit', '-qm', 'Initial Story')
    const initial = git('rev-parse', 'HEAD')
    for (let i = 0; i < 105; i++) git('commit', '--allow-empty', '-qm', 'Earlier revision ' + i)
    const base = 'http://127.0.0.1:' + await freePort()
    const server = spawn(process.execPath, ['.output/server/index.mjs'], { env: {
      PATH: process.env.PATH, HOME: root, PI_CODING_AGENT_DIR: join(root, 'pi'), PI_OFFLINE: '1',
      NOVELTEA_SKILLS_DIR: process.env.NOVELTEA_SKILLS_DIR ?? join(homedir(), 'dev/noveltea-skills/skills'), LANGSMITH_TRACING: 'false',
      STUDIO_AUTH_MODE: 'local', STUDIO_DATA_DIR: join(root, 'data'), HOST: '127.0.0.1', PORT: new URL(base).port,
    }, stdio: ['ignore', 'pipe', 'pipe'] })
    let logs = ''
    server.stdout.on('data', chunk => { logs += chunk })
    server.stderr.on('data', chunk => { logs += chunk })
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
    let debugPage: Page | undefined
    try {
      for (let i = 0; i < 100; i++) {
        try { if ((await fetch(base)).ok) break } catch {}
        if (i === 99) throw new Error('Local Studio did not start')
        await delay(100)
      }
      browser = await chromium.launch({ headless: true })
      const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 }, colorScheme: 'dark' })
      debugPage = page
      page.setDefaultTimeout(10000)
      const errors: string[] = [], outside: string[] = []
      page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
      page.on('pageerror', error => errors.push(error.message))
      const failures: string[] = []
      const requests: string[] = []
      page.on('response', response => { if (response.status() >= 400) failures.push(response.status() + ' ' + response.url()) })
      page.on('request', request => {
        const url = new URL(request.url())
        if (url.origin !== base && /^https?:/.test(request.url())) outside.push(request.url())
        if (request.method() === 'GET') requests.push(url.pathname)
      })
      await page.addInitScript(() => localStorage.setItem('studio.appearance', 'system'))
      async function capture(state: string) {
        for (const theme of ['dark', 'light'] as const) {
          await page.emulateMedia({ colorScheme: theme })
          await page.locator(theme === 'dark' ? 'html.dark' : 'html:not(.dark)').waitFor()
          await overflow(page)
          if (state === 'empty') await auditContrast(page, 'local-' + device + '-' + theme)
          await page.screenshot({ animations: 'disabled', path: join(artifacts, 'local-' + device + '-' + theme + '-' + state + '.png') })
        }
        await page.emulateMedia({ colorScheme: 'dark' })
      }
      async function nav(name: string) {
        await openWorkspaceNavigation(page)
        await page.getByRole(name === 'New Story' || name === 'New Thread' ? 'button' : 'link', { name, exact: true }).click()
      }
      const header = page.locator('.chat-header')
      const composer = page.getByLabel('Author prompt')
      await page.goto(base)
      await page.getByRole('heading', { name: 'Dashboard', exact: true }).waitFor()
      await capture('empty')
      await nav('New Story')
      await page.getByLabel('Title', { exact: true }).fill('Managed Story')
      await page.getByRole('button', { name: 'Create', exact: true }).click()
      await header.getByText('Managed Story', { exact: true }).waitFor()
      await page.locator('.composer:not(:has([role="status"]))').waitFor()
      await openWorkspaceNavigation(page)
      await page.getByRole('button', { name: 'New Thread for Managed Story', exact: true }).click()
      await page.getByLabel('Title', { exact: true }).fill('Alternate')
      await page.getByRole('button', { name: 'Create', exact: true }).click()
      await header.getByText('Alternate', { exact: true }).waitFor()
      await nav('Main')
      await header.getByText('Main', { exact: true }).waitFor()
      await nav('Alternate')
      await header.getByText('Alternate', { exact: true }).waitFor()
      await railAction(page, 'Thread', 'Alternate', 'Rename')
      await page.getByLabel('Title', { exact: true }).fill('Renamed')
      await page.getByRole('button', { name: 'Save', exact: true }).click()
      await header.getByText('Renamed', { exact: true }).waitFor()
      await railAction(page, 'Thread', 'Renamed', 'Delete')
      const alert = page.getByRole('alertdialog', { name: 'Delete Renamed?' })
      await alert.waitFor()
      await page.keyboard.press('Escape')
      await alert.waitFor({ state: 'hidden' })
      if (!mobile) await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Thread actions for Renamed')
      const archivedUrl = page.url()
      await railAction(page, 'Thread', 'Renamed', 'Archive')
      await header.getByText('Main', { exact: true }).waitFor()
      const archived = await openArchivedRail(page)
      await archived.getByRole('link', { name: 'Renamed', exact: true }).click()
      await page.waitForURL(archivedUrl)
      await header.getByText('Renamed', { exact: true }).waitFor()
      await railAction(page, 'Thread', 'Renamed', 'Restore', true)
      await railAction(page, 'Thread', 'Renamed', 'Archive')
      await header.getByText('Main', { exact: true }).waitFor()
      await railAction(page, 'Thread', 'Main', 'Delete')
      await page.getByRole('alertdialog').getByRole('button', { name: 'Delete Thread' }).click()
      await header.getByText('No Thread selected', { exact: true }).waitFor()
      const managedStoryUrl = page.url()
      await openWorkspaceNavigation(page)
      await railAction(page, 'Story', 'Managed Story', 'Archive')
      await (await openArchivedRail(page)).getByRole('link', { name: 'Managed Story', exact: true }).waitFor()
      await openWorkspaceNavigation(page)
      await page.getByRole('link', { name: /^(Dashboard|NovelTea Studio home)$/ }).click()
      const dashboardStories = page.getByRole('region', { name: 'Stories', exact: true })
      await dashboardStories.getByRole('link', { name: 'View all' }).waitFor()
      assert.equal(await dashboardStories.getByRole('link', { name: /Managed Story/ }).count(), 0)
      await dashboardStories.getByRole('link', { name: 'View all' }).click()
      await page.getByRole('heading', { name: 'Stories', exact: true }).waitFor()
      await page.getByText('No Stories to display.', { exact: false }).waitFor()
      assert.equal(await page.getByRole('link', { name: /Managed Story/ }).count(), 0)
      await page.getByRole('button', { name: 'Show archives' }).click()
      await page.getByRole('link', { name: /Managed Story.*Archived/ }).click()
      await header.getByText('Managed Story', { exact: true }).waitFor()
      await openWorkspaceNavigation(page)
      await railAction(page, 'Story', 'Managed Story', 'Restore', true)
      await openWorkspaceNavigation(page)
      await page.getByRole('region', { name: 'Stories', exact: true }).getByRole('link', { name: 'Managed Story', exact: true }).waitFor()
      // Restoring a Story must not restore its independently archived Thread.
      await (await openArchivedRail(page)).getByRole('link', { name: 'Renamed', exact: true }).waitFor()
      assert.equal(await page.getByRole('region', { name: 'Active Threads' }).getByRole('link', { name: 'Renamed', exact: true }).count(), 0)
      assert.equal(page.url(), managedStoryUrl)
      await openWorkspaceNavigation(page)
      await page.getByRole('link', { name: 'Repositories', exact: true }).click()
      await page.getByRole('link', { name: 'Add repository', exact: true }).click()
      await page.getByLabel('Absolute Git repository path').fill(source)
      await page.getByRole('button', { name: 'Register local repository' }).click()
      await page.getByRole('heading', { name: source, exact: true }).waitFor()
      const localRepoUrl = page.url()
      await page.getByRole('button', { name: 'Archive Repository', exact: true }).click()
      await page.getByRole('button', { name: 'Restore Repository', exact: true }).waitFor()
      await page.getByRole('link', { name: 'Back to repositories' }).click()
      await page.getByRole('button', { name: 'Show archives' }).click()
      await page.getByRole('link', { name: new RegExp(source) }).click()
      assert.equal(page.url(), localRepoUrl)
      await page.getByRole('button', { name: 'Restore Repository', exact: true }).click()
      await page.getByRole('button', { name: 'Archive Repository', exact: true }).waitFor()
      await openWorkspaceNavigation(page)
      await page.getByRole('link', { name: /^(Dashboard|NovelTea Studio home)$/ }).click()
      await nav('New Story')
      await page.getByLabel('Title', { exact: true }).fill('Connected Story')
      await page.getByRole('combobox', { name: 'Repository' }).click()
      await page.getByRole('option', { name: source, exact: true }).click()
      await page.getByLabel('Import existing local Story').check()
      await page.getByLabel('Story subdirectory (optional)').fill('story')
      await page.getByRole('button', { name: 'Import', exact: true }).click()
      await header.getByText('Connected Story', { exact: true }).waitFor()
      await page.locator('.composer:not(:has([role="status"]))').waitFor()
      await nav('Managed Story')
      await header.getByText('Managed Story', { exact: true }).waitFor()
      await nav('Connected Story')
      await header.getByText('Connected Story', { exact: true }).waitFor()
      await composer.fill('Unsent local draft')
      await capture('active')
      assert.equal(await page.locator('.studio-header').count(), 0)
      assert.equal(await page.getByText('Live', { exact: true }).count(), 0)
      if (!mobile) {
        const heads = await page.locator('.sidebar-header, .chat-header, .inspector-header').evaluateAll(elements => elements.map(el => ({ top: el.getBoundingClientRect().top, height: el.getBoundingClientRect().height })))
        assert.equal(heads.length, 3)
        assert.ok(heads.every(rect => rect.top === heads[0]!.top && rect.height === heads[0]!.height))
        const left = page.getByRole('separator', { name: 'Resize sidebar' })
        const original = await left.getAttribute('aria-valuenow')
        await left.press('ArrowRight')
        assert.notEqual(await left.getAttribute('aria-valuenow'), original)
        await left.press('ArrowLeft')
        await page.getByRole('button', { name: 'Collapse sidebar' }).focus()
        await page.keyboard.press('Control+b')
        await page.getByRole('button', { name: 'Expand sidebar' }).waitFor()
        await page.getByRole('navigation', { name: 'Studio navigation' }).getByRole('link', { name: 'Dashboard' }).waitFor()
        await capture('collapsed-sidebar')
        await page.keyboard.press('Control+b')
        await page.getByRole('button', { name: 'Collapse sidebar' }).waitFor()
        await page.keyboard.press('Control+Alt+b')
        await page.getByRole('button', { name: 'Expand Inspector' }).waitFor()
        await page.keyboard.press('Control+Alt+b')
        await page.getByRole('button', { name: 'Maximize Inspector' }).click()
        await page.locator('#workspace-chat').waitFor({ state: 'hidden' })
        await capture('maximized-inspector')
        await page.getByRole('button', { name: 'Restore Inspector' }).click()
        await composer.waitFor()
      } else {
        await openWorkspaceNavigation(page)
        await capture('drawer')
        await page.keyboard.press('Escape')
        await page.getByRole('dialog', { name: 'Stories and Threads' }).waitFor({ state: 'hidden' })
      }
      assert.equal(await composer.inputValue(), 'Unsent local draft')
      if (mobile) await page.getByRole('tab', { name: 'Inspector', exact: true }).click()
      const inspector = page.locator('#workspace-inspector')
      await inspector.getByRole('tab', { name: 'Outline' }).click()
      await inspector.getByText('Native validation passed', { exact: true }).waitFor()
      await inspector.getByRole('button', { name: /^mara draft/ }).click()
      await inspector.getByText('Mara watches the harbor.', { exact: true }).waitFor()
      await inspector.getByText('Remote image', { exact: true }).waitFor()
      assert.equal(await inspector.locator('img, script').count(), 0)
      await inspector.getByText('YAML frontmatter', { exact: true }).waitFor()
      await capture('explorer')
      assert.match(await inspector.getByRole('navigation', { name: 'File breadcrumb' }).innerText(), /characters \/ mara.md/)
      await inspector.getByRole('button', { name: 'Hide file tree' }).click()
      await inspector.getByRole('complementary', { name: 'Story file tree' }).waitFor({ state: 'hidden' })
      await inspector.getByRole('button', { name: 'Show file tree' }).click()
      await inspector.getByRole('complementary', { name: 'Story file tree' }).waitFor()
      await inspector.getByRole('tab', { name: 'Outline' }).click()
      await graphWorkflow(page, capture, 'Mara watches the harbor.')
      await historyWorkflow(page, initial, capture)
      await inspector.getByRole('tab', { name: 'History' }).click()
      await inspector.getByText('No checkpoints yet.', { exact: false }).waitFor()
      if (mobile) await page.getByRole('tab', { name: 'Chat', exact: true }).click()
      else {
        const splitter = page.getByRole('separator', { name: 'Resize Chat and Inspector' })
        const box = (await splitter.boundingBox())!
        const value = await splitter.getAttribute('aria-valuenow')
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
        await page.mouse.down()
        await page.mouse.move(box.x + 75, box.y + box.height / 2, { steps: 5 })
        await page.mouse.up()
        assert.notEqual(await splitter.getAttribute('aria-valuenow'), value)
      }
      assert.equal(await composer.inputValue(), 'Unsent local draft')
      const streams = () => requests.filter(path => path.endsWith('/events')).length
      await openGeneralSettings(page)
      const settings = page.getByRole('main', { name: 'Settings', exact: true })
      // Real form validation failure and successful retry without losing chat or SSE.
      const profile = settings.getByLabel('Profile name').first()
      const originalName = await profile.inputValue()
      await profile.fill(await settings.getByLabel('Profile name').nth(1).inputValue())
      await settings.getByRole('button', { name: 'Save settings' }).click()
      await settings.getByText('Role profile IDs and names must be unique', { exact: true }).waitFor()
      await profile.fill(originalName)
      await settings.getByLabel('Model calls', { exact: true }).fill('7')
      await capture('settings')
      await settings.getByRole('button', { name: 'Save settings' }).click()
      await page.getByText('Settings saved.', { exact: true }).waitFor()
      await page.getByRole('link', { name: 'Back to workspace' }).click()
      await settings.waitFor({ state: 'hidden' })
      assert.equal(await composer.inputValue(), 'Unsent local draft')
      await openGeneralSettings(page)
      assert.equal(await settings.getByLabel('Model calls', { exact: true }).inputValue(), '7')
      await page.getByRole('link', { name: 'Back to workspace' }).click()
      await settings.waitFor({ state: 'hidden' })
      await page.locator('.composer:not(:has([role="status"]))').waitFor()
      const settingsStreams = streams()
      await page.getByRole('button', { name: 'Thread settings' }).click()
      const threadSettings = page.getByRole('dialog', { name: 'Thread settings' })
      await threadSettings.getByLabel('Tokens', { exact: true }).fill('1234')
      await capture('thread-settings')
      await threadSettings.getByRole('button', { name: 'Save Thread settings' }).click()
      await threadSettings.waitFor({ state: 'hidden' })
      await page.getByRole('button', { name: 'Thread settings' }).click()
      assert.equal(await threadSettings.getByLabel('Tokens', { exact: true }).inputValue(), '1234')
      await threadSettings.getByRole('button', { name: 'Reset overrides' }).click()
      await threadSettings.getByRole('button', { name: 'Save Thread settings' }).click()
      await threadSettings.waitFor({ state: 'hidden' })
      assert.equal(await composer.inputValue(), 'Unsent local draft')
      await page.locator('.composer:not(:has([role="status"]))').waitFor()
      assert.equal(streams(), settingsStreams, 'Settings must preserve existing SSE stream')
      // Increase the default for the real Pi runtime: each role can make
      // both a tool-call request and a terminal assistant request.
      await openGeneralSettings(page)
      await settings.getByLabel('Model calls', { exact: true }).fill('100')
      await settings.getByRole('button', { name: 'Save settings' }).click()
      await page.getByText('Settings saved.', { exact: true }).waitFor()
      await page.getByRole('link', { name: 'Back to workspace' }).click()
      await settings.waitFor({ state: 'hidden' })
      const author = page.getByRole('region', { name: 'Author interaction' })
      const settled = page.getByRole('region', { name: 'Settled Trace' })
      const unit = (objective: string, review = 'trivial', skill = 'nt-narrative-composition') => ({ name: 'dispatch_units', args: { units: [{ objective, skills: [skill], review }] } })
      const change = (path: string, oldText: string, newText: string) => ({ name: 'edit', args: { path, oldText, newText } })
      const done = { name: 'complete_turn', args: { response: 'Done.' } }
      const reviewPass = { name: 'submit_review', args: { verdict: 'pass', summary: 'Works', blockers: [], dispositions: [], suggestions: [] } }
      async function send(prompt: string) {
        await composer.fill(prompt)
        await page.getByRole('button', { name: 'Send', exact: true }).click()
      }
      async function complete(count: number) {
        await settled.getByRole('button', { name: /Turn completed/ }).nth(count - 1).waitFor({ timeout: 20000 })
      }
      async function chat() {
        if (mobile && !(await page.locator('#workspace-chat').isVisible())) await page.getByRole('tab', { name: 'Chat', exact: true }).click()
      }
      async function tab(name: string) {
        if (mobile && !(await inspector.isVisible())) await page.getByRole('tab', { name: 'Inspector', exact: true }).click()
        await inspector.getByRole('tab', { name, exact: true }).click()
      }
      let releaseLocal!: () => void
      const localGate = new Promise<void>(resolve => { releaseLocal = resolve })
      releases.push(releaseLocal)
      let releaseLocalFinish!: () => void
      const localFinishGate = new Promise<void>(resolve => { releaseLocalFinish = resolve })
      releases.push(releaseLocalFinish)
      model.actions.push(unit('Local edit'), { ...change('characters/mara.md', 'watches', 'scans'), before: () => localGate }, { ...done, before: () => localFinishGate })
      await send('Local edit')
      await page.getByText('Work unit: Local edit', { exact: true }).waitFor()
      await page.reload()
      await page.locator('.composer:not(:has([role="status"]))').waitFor()
      await page.getByText('Work unit: Local edit', { exact: true }).waitFor()
      await capture('active-trace')
      const catalog = await rpcEndpoint('getStoryCatalog')
      const turn = requests.slice().reverse().find(path => /^\/api\/threads\/[^/]+\/turn$/.test(path))
      assert.ok(turn)
      async function assertQuiet() {
        await delay(700)
        const from = requests.length
        await delay(3600)
        assert.deepEqual(requests.slice(from).filter(path => path === catalog || path === turn), [])
        await page.locator('.composer:not(:has([role="status"]))').waitFor()
      }
      await assertQuiet()
      if (mobile) await page.getByRole('tab', { name: 'Inspector', exact: true }).click()
      const assertCamera = await graphCamera(page)
      const beforeRevision = requests.length
      releaseLocal()
      await assertCamera()
      await chat()
      await page.getByRole('region', { name: 'Active Trace' }).getByRole('button', { name: 'Checkpoint committed', exact: true }).waitFor()
      await page.getByRole('region', { name: 'Active Trace' }).getByRole('button', { name: 'Checkpoint committed', exact: true }).click()
      if (mobile) await page.getByRole('tab', { name: 'Inspector', exact: true }).click()
      await page.getByText('Pinned trace', { exact: true }).waitFor()
      assert.ok(requests.slice(beforeRevision).includes(catalog))
      await chat()
      await assertQuiet()
      releaseLocalFinish()
      await complete(1)
      model.actions.push(unit('Change local protected setting'), change('creative-direction/harbor.md', 'Set on the harbor.', 'Set on the shore.'), done)
      await send('Change local protected setting')
      await author.getByText('Protected canon approval', { exact: true }).waitFor()
      await capture('protected-approval')
      await author.getByRole('button', { name: /Inspect staged diff/ }).click()
      await page.getByText('+    statement: Set on the shore.', { exact: true }).waitFor()
      await chat()
      await author.getByRole('button', { name: 'Approve Protected canon changes' }).click()
      await complete(2)
      await page.getByRole('button', { name: 'Thread settings' }).click()
      await threadSettings.getByLabel('Model calls', { exact: true }).fill('3')
      await threadSettings.getByRole('button', { name: 'Save Thread settings' }).click()
      await threadSettings.waitFor({ state: 'hidden' })
      model.actions.push(unit('Local budget edit'), change('characters/mara.md', 'scans', 'surveys'), done)
      await send('Local budget edit')
      await author.getByText('Budget pause', { exact: true }).waitFor()
      await capture('budget-pause')
      await author.getByLabel(/Model calls/).fill('20')
      await author.getByRole('button', { name: 'Resume Turn' }).click()
      await complete(3)
      await page.getByRole('button', { name: 'Thread settings' }).click()
      await threadSettings.getByRole('button', { name: 'Reset overrides' }).click()
      await threadSettings.getByRole('button', { name: 'Save Thread settings' }).click()
      await threadSettings.waitFor({ state: 'hidden' })
      let releasePause!: () => void
      let pauseReady!: () => void
      const pauseGate = new Promise<void>(resolve => { releasePause = resolve })
      const pauseEntered = new Promise<void>(resolve => { pauseReady = resolve })
      releases.push(releasePause)
      model.actions.push(unit('Local steering'), { ...change('characters/mara.md', 'surveys', 'observes'), after: () => { pauseReady(); return pauseGate } }, done)
      await send('Local steering')
      await page.getByText('Work unit: Local steering', { exact: true }).waitFor()
      await Promise.race([pauseEntered, delay(10000, undefined, { ref: false }).then(() => { throw new Error("Local author edit did not enter pause barrier") })])
      await page.getByLabel('Steering', { exact: true }).fill('Keep the lamp dark')
      await page.getByRole('button', { name: 'Send Steering' }).click()
      await page.locator('.composer').getByRole('button', { name: 'Pause', exact: true }).click()
      releasePause()
      await author.getByText('Turn pause', { exact: true }).waitFor()
      await author.getByRole('button', { name: 'Resume Turn' }).click()
      await complete(4)
      await page.getByText('Delivered', { exact: false }).last().waitFor()
      let releaseCancel!: () => void
      let cancelReady!: () => void
      const cancelGate = new Promise<void>(resolve => { releaseCancel = resolve })
      const cancelEntered = new Promise<void>(resolve => { cancelReady = resolve })
      releases.push(releaseCancel)
      model.actions.push(unit('Local cancel'), { ...change('characters/mara.md', 'observes', 'unfinished'), after: () => { cancelReady(); return cancelGate } })
      await send('Local cancel')
      await page.getByText('Work unit: Local cancel', { exact: true }).waitFor()
      await Promise.race([cancelEntered, delay(10000, undefined, { ref: false }).then(() => { throw new Error("Local author edit did not enter cancellation barrier") })])
      await page.locator('.composer').getByRole('button', { name: 'Cancel Turn' }).click()
      await page.getByRole('alertdialog', { name: 'Confirm cancellation' }).getByRole('button', { name: 'Confirm Cancel' }).click()
      releaseCancel()
      await settled.getByRole('button', { name: /Turn cancelled/ }).waitFor()
      await nav('New Story')
      await page.getByLabel('Title', { exact: true }).fill('Local Foundation')
      await page.getByRole('button', { name: 'Create', exact: true }).click()
      await header.getByText('Local Foundation', { exact: true }).waitFor()
      await page.locator('.composer:not(:has([role="status"]))').waitFor()
      model.actions.push({ name: 'ask_author', args: { allowDelegateRemaining: true, questions: [{ id: 'setting', prompt: 'Where?', options: [], allowFreeText: true, allowDelegation: true }] } },
        unit('Draft Creative Direction', 'standard', 'nt-story-discovery'),
        { name: 'write', args: { path: 'creative-direction/harbor.md', content: foundation } }, reviewPass, done)
      await send('Develop the local harbor')
      await author.getByText('Question set', { exact: true }).waitFor()
      const answer = author.getByRole('textbox', { name: /Where\?\s*Your answer/ })
      await answer.fill('Harbor')
      if (mobile) { await tab('Outline'); await chat(); assert.equal(await answer.inputValue(), 'Harbor') }
      await capture('question')
      await author.getByRole('button', { name: 'Submit answers' }).click()
      await author.getByText('Foundation approval', { exact: true }).waitFor()
      await author.getByRole('checkbox', { name: 'Balanced pacing.' }).check()
      await capture('foundation')
      await author.getByRole('button', { name: 'Approve selected decisions' }).click()
      await complete(1)
      await tab('History')
      const pausedCheckpoint = inspector.getByRole('article').filter({ hasText: /Foundation approval/i }).first()
      await pausedCheckpoint.getByRole('button', { name: 'Rewind', exact: true }).click()
      const rewind = page.getByRole('dialog', { name: 'Rewind Thread' })
      await rewind.getByRole('checkbox', { name: 'Quiet tension.' }).check()
      // Foundation clearance is already present at the rewound approval checkpoint.
      model.actions.push(done)
      await rewind.getByRole('button', { name: 'Approve selected decisions' }).click()
      await rewind.waitFor({ state: 'hidden' })
      await chat()
      await complete(2)
      await tab('History')
      await pausedCheckpoint.getByRole('button', { name: 'Fork', exact: true }).click()
      const fork = page.getByRole('dialog', { name: 'Fork Thread' })
      await fork.getByLabel('Thread title').fill('Local Alternate')
      await fork.getByRole('button', { name: 'Create fork' }).click()
      await fork.waitFor({ state: 'hidden' })
      await chat()
      await header.getByText('Local Alternate', { exact: true }).waitFor()
      await tab('History')
      await page.getByText('Fork ancestry', { exact: true }).waitFor()
      await capture('timeline')
      await chat()
      // Delete the earlier Story with an archived Thread; the historical fork
      // above may still be awaiting an Author response and must not be deleted.
      await nav('Managed Story')
      await header.getByText('Managed Story', { exact: true }).waitFor()
      await openWorkspaceNavigation(page)
      await railAction(page, 'Story', 'Managed Story', 'Delete')
      const deleteStory = page.getByRole('alertdialog')
      await deleteStory.getByRole('button', { name: 'Cancel', exact: true }).click()
      await openWorkspaceNavigation(page)
      await railAction(page, 'Story', 'Managed Story', 'Delete')
      await deleteStory.getByRole('button', { name: 'Delete Story', exact: true }).click()
      await page.getByRole('heading', { name: 'Dashboard', exact: true }).waitFor()
      await openWorkspaceNavigation(page)
      await page.getByRole('link', { name: 'Repositories', exact: true }).click()
      const managedRepo = page.getByRole('link', { name: /Studio-managed/ }).first()
      const removedRepo = await managedRepo.getAttribute('href')
      assert.ok(removedRepo)
      await managedRepo.click()
      await page.getByText('No Stories registered in this repository yet.', { exact: true }).waitFor()
      await page.getByRole('button', { name: 'Delete Repository', exact: true }).click()
      await page.getByRole('alertdialog').getByRole('button', { name: 'Delete Repository', exact: true }).click()
      await page.getByRole('heading', { name: 'Repositories', exact: true }).waitFor()
      assert.equal(await page.locator('a[href=' + JSON.stringify(removedRepo) + ']').count(), 0)
      assert.deepEqual(model.actions, [])
      assert.deepEqual(model.failures, [])
      assert.deepEqual(outside, [])
      assert.deepEqual(errors, [], JSON.stringify(failures))
      assert.equal(git('status', '--porcelain'), '')
    } catch (error) {
      throw new Error('Local UI proof failed: ' + String(error) + '\nModel fixture: ' + JSON.stringify(model.failures) + '\nPending actions: ' + JSON.stringify(model.actions.map(a => a.name)) + '\nDOM: ' + await debugPage?.locator('body').innerText().catch(() => '') + '\n' + logs, { cause: error })
    } finally {
      for (const release of releases) release()
      await browser?.close()
      if (server.exitCode === null && server.signalCode === null) { const exited = once(server, 'exit'); server.kill(); await exited }
      await rm(root, { recursive: true, force: true })
    }
  })
}

// Separate native fixtures keep chronology certification independent of the
// lifecycle/worker fixture and its scripted authoring operations.
for (const mobile of [false, true]) {
  test('offline native chronology and Story Reader (' + (mobile ? 'mobile' : 'desktop') + ')', { timeout: 90_000 }, async t => {
    assertOffline()
    const root = await mkdtemp(join(tmpdir(), 'studio-ui-reader-'))
    const data = join(root, 'data'), workspace = join(root, 'git')
    const db = await openCurrentDeployment(data, workspace)
    const store = new StudioStore(db.shared)
    const owner = await store.ensureUser({ id: 'local-admin', email: 'admin@local.invalid', name: 'Local admin', role: 'admin' })
    const repos = new StoryRepoManager(store, data, 'local', undefined, { workspaceDir: workspace })
    let server: ReturnType<typeof spawn> | undefined
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
    try {
      async function seed(partial: boolean) {
        const repo = join(root, partial ? 'planned' : 'branching')
        const storyDir = join(repo, 'story')
        await mkdir(repo)
        await cp(join(process.env.NOVELTEA_SKILLS_DIR ?? join(homedir(), 'dev/noveltea-skills/skills'), 'nt-catalog/examples/harbor-note'), storyDir, { recursive: true })
        await makePrerequisitesOnly(storyDir)
        const first = join(storyDir, 'authored-content/z-note-text.md')
        const second = join(storyDir, 'authored-content/a-end.md')
        // Both scenes link to the branching Event, leaving the opening Event unwritten.
        await writeFile(first, (await readFile(first, 'utf8')).replace('events: [event.z-find-note, event.a-share-note]', 'events: [event.a-share-note]').replace('title: The Harbor Note', 'title: First Scene'))
        await writeFile(second, (await readFile(second, 'utf8')).replace('title: The Harbor Note', 'title: Second Scene').replace('Ada discovers the note:', 'Neri studies the note:'))
        const milestone = join(storyDir, 'milestones/z-found.md')
        await writeFile(milestone, (await readFile(milestone, 'utf8')).replace('title: Decide What to Do With the Note', 'title: Find the Note'))
        if (!partial) await rm(milestone) // Opening Event precedes the only fulfillment Event.
        if (partial) {
          await addUnboundMilestone(storyDir)
          const path = join(storyDir, 'milestones/aa-planned.md')
          await writeFile(path, (await readFile(path, 'utf8')).replace('title: Decide What to Do With the Note', 'title: Planned Milestone'))
        }
        const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
        git('init', '-qb', 'main')
        const latestProse = await readFile(first, 'utf8')
        await writeFile(first, latestProse.replace('Ada discovers the note:', 'Ada uncovers the earlier note:'))
        git('add', '.')
        git('-c', 'user.name=UI Test', '-c', 'user.email=ui@example.test', 'commit', '-qm', 'Historical branching fixture')
        const historical = git('rev-parse', 'HEAD')
        await writeFile(first, latestProse)
        git('add', '.')
        git('-c', 'user.name=UI Test', '-c', 'user.email=ui@example.test', 'commit', '-qm', 'Native branching fixture')
        const story = await repos.createStory(owner.id, { title: partial ? 'Planned Story' : 'Branching Story', sourceKind: 'local', repoPath: repo, storySubdir: 'story' })
        const [thread] = await store.listThreads(owner.id, story.id)
        assert.ok(thread)
        return { path: '/stories/' + story.id + '/' + thread.id, storyId: story.id, historical }
      }
      const branching = await seed(false), planned = await seed(true)
      const base = 'http://127.0.0.1:' + await freePort()
      server = spawn(process.execPath, ['.output/server/index.mjs'], { env: {
        PATH: process.env.PATH, HOME: root, PI_OFFLINE: '1', LANGSMITH_TRACING: 'false',
        NOVELTEA_SKILLS_DIR: process.env.NOVELTEA_SKILLS_DIR ?? join(homedir(), 'dev/noveltea-skills/skills'),
        STUDIO_AUTH_MODE: 'local', STUDIO_DATA_DIR: data, STUDIO_GIT_CACHE_DIR: workspace, HOST: '127.0.0.1', PORT: new URL(base).port,
      }, stdio: 'ignore' })
      for (let i = 0; i < 100; i++) {
        try { if ((await fetch(base)).ok) break } catch {}
        if (i === 99) throw new Error('Reader fixture Studio did not start')
        await delay(100)
      }
      browser = await chromium.launch({ headless: true })
      const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 }, colorScheme: 'dark' })
      page.setDefaultTimeout(10000)
      const errors: string[] = [], batchRequests: string[] = [], fileRequests: string[] = []
      const [batchRpc, fileRpc] = await Promise.all(['getStoryScenes', 'getStoryFile'].map(rpcEndpoint))
      page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
      page.on('pageerror', error => errors.push(error.message))
      page.on('request', request => {
        const pathname = new URL(request.url()).pathname
        if (pathname === batchRpc) batchRequests.push(request.postData() ?? '')
        if (pathname === fileRpc) fileRequests.push(request.url())
      })
      await page.addInitScript(() => localStorage.setItem('studio.appearance', 'system'))
      await mkdir(artifacts, { recursive: true })
      async function capture(state: string) {
        for (const theme of ['dark', 'light'] as const) {
          await page.emulateMedia({ colorScheme: theme })
          await page.locator(theme === 'dark' ? 'html.dark' : 'html:not(.dark)').waitFor()
          await overflow(page)
          await page.screenshot({ animations: 'disabled', path: join(artifacts, 'reader-' + (mobile ? 'mobile' : 'desktop') + '-' + theme + '-' + state + '.png') })
        }
        await page.emulateMedia({ colorScheme: 'dark' })
      }
      await page.goto(base + branching.path)
      if (mobile) await page.getByRole('tab', { name: 'Inspector', exact: true }).click()
      const inspector = page.locator('#workspace-inspector')
      await inspector.getByText('Native validation passed', { exact: true }).waitFor()
      const progression = inspector.getByRole('region', { name: 'Chronological Progression' })
      const progressionText = await progression.innerText()
      assert.ok(progressionText.indexOf('Find the Warning') >= 0 && progressionText.indexOf('Find the Warning') < progressionText.indexOf('Choose Whether to Share'))
      const cast = inspector.getByRole('button', { name: 'Cast & World' })
      await cast.click()
      assert.equal(await cast.getAttribute('aria-expanded'), 'false')
      await capture('outline')
      await inspector.getByRole('tab', { name: 'Read', exact: true }).click()
      await inspector.getByText(/Ada discovers the note:/).waitFor()
      await inspector.getByText(/Neri studies the note:/).waitFor()
      assert.equal(batchRequests.length, 1)
      assert.ok(batchRequests[0]?.includes('authored-content/z-note-text.md') && batchRequests[0]?.includes('authored-content/a-end.md'))
      assert.deepEqual(fileRequests, [], 'Reader must use batch scene request, not per-file RPCs')
      await inspector.getByText('Unwritten Event', { exact: true }).waitFor()
      const branch = inspector.locator('[aria-label="Active branches"]').first()
      const before = await branch.innerText()
      assert.match(before, /decide\/(share|hide)/)
      await capture('read')
      await inspector.getByLabel('Reading route').click()
      await page.getByRole('option', { name: new RegExp(before.includes('decide/share') ? 'Show the Note\\?: hide' : 'Show the Note\\?: share') }).click()
      const routeUrl = page.url()
      assert.ok(new URL(routeUrl).searchParams.get('route'))
      await branch.getByText(before.includes('decide/share') ? 'decide/hide' : 'decide/share', { exact: true }).waitFor()
      assert.equal(batchRequests.length, 1, 'Identical scene batches should be reused across routes')
      await page.goBack()
      await branch.getByText(before.includes('decide/share') ? 'decide/share' : 'decide/hide', { exact: true }).waitFor()
      await page.goForward()
      await page.waitForURL(routeUrl)
      await inspector.getByRole('button', { name: 'Open in Files: First Scene' }).click()
      await inspector.getByRole('navigation', { name: 'File breadcrumb' }).getByText('authored-content / z-note-text.md').waitFor()
      await page.goBack()
      await page.waitForURL(routeUrl)
      await inspector.getByRole('button', { name: 'Focus in Graph: Choose Whether to Share' }).first().click()
      await inspector.locator('.react-flow__node[data-id="event.a-share-note"]').waitFor()
      if (!mobile) await inspector.getByRole('button', { name: 'Collapse Inspector' }).click()
      await page.goto(base + branching.path + '?tab=read&route=xxh3-128:' + '0'.repeat(32))
      await inspector.getByText(/This reading route is no longer available/).waitFor()
      await page.goto(base + branching.path + '?tab=read&route=invalid')
      await inspector.getByText(/Invalid Inspector parameters: route/).waitFor()
      // Choose a real historical revision in Diff, then switch to Read.
      await inspector.getByRole('tab', { name: 'Diff', exact: true }).click()
      await inspector.getByLabel('Diff revision').click()
      await page.getByRole('option', { name: new RegExp('^' + branching.historical.slice(0, 8)) }).click()
      await page.waitForURL(url => url.searchParams.get('rev') === branching.historical)
      await inspector.getByRole('tab', { name: 'Read', exact: true }).click()
      await inspector.getByText(/Ada uncovers the earlier note:/).waitFor()
      assert.equal(new URL(page.url()).searchParams.get('rev'), branching.historical)
      await inspector.getByRole('button', { name: 'Return to current revision' }).click()
      await inspector.getByText(/Ada discovers the note:/).waitFor()
      assert.equal(new URL(page.url()).searchParams.has('rev'), false)
      if (mobile) await page.getByRole('tab', { name: 'Chat', exact: true }).click()
      await page.goBack()
      await inspector.getByText(/Ada uncovers the earlier note:/).waitFor()
      // Use a Story row, not the direct Thread link; only the Read tab carries.
      if (mobile) await page.getByRole('button', { name: 'Open Stories and Threads' }).click()
      await page.getByRole('region', { name: 'Stories', exact: true }).getByRole('link', { name: 'Planned Story', exact: true }).click()
      await page.waitForURL(url => url.pathname === planned.path && url.searchParams.get('tab') === 'read')
      assert.deepEqual([...new URL(page.url()).searchParams.keys()], ['tab'])
      await inspector.getByText(/No witnessed Story routes yet/).waitFor()
      await page.goto(base + planned.path)
      if (mobile) await page.getByRole('tab', { name: 'Inspector', exact: true }).click()
      await inspector.getByRole('region', { name: 'Unbound / Planned' }).getByRole('button', { name: /^Planned Milestone/ }).waitFor()
      await capture('planned')
      assert.deepEqual(errors, [])
    } finally {
      await browser?.close()
      if (server && server.exitCode === null && server.signalCode === null) { const exited = once(server, 'exit'); server.kill(); await exited }
      await db.shared.close()
      await rm(root, { recursive: true, force: true })
    }
  })
}
