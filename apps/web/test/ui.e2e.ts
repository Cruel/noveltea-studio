import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn, execFileSync } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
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
const foundation = record('creative-direction', 'harbor',
  'premise: A watchkeeper races the tide.\ncentral_conflict: The fleet cannot see the fog bank.\ngenre: Mystery\ntone: Quiet tension\nplayer_experience: Warn the fleet.\nscope: One evening on the quay.\n', 'Mara keeps watch.')
  .replace('status: draft', 'status: proposed')
  .replace('decisions: []', 'decisions:\n  - id: setting\n    statement: Set on the harbor.\n    origin: user\n    authority: user-protected\n  - id: pace\n    statement: Balanced pacing.\n    origin: agent\n    authority: delegated\n  - id: tone\n    statement: Quiet tension.\n    origin: agent\n    authority: delegated')
type Step = (request: PiRunRequest) => Promise<unknown>
const dispatch = (objective: string, review = 'trivial', skill = 'nt-narrative-composition'): Step =>
  request => tool(request, 'dispatch_units', { units: [{ objective, skills: [skill], review }] })
const finish: Step = request => tool(request, 'complete_turn')
const pass: Step = request => tool(request, 'submit_review', { verdict: 'pass', summary: 'Works', blockers: [], suggestions: [] })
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
test('offline production split Web (' + device + ', ' + provider + '): real worker Trace survives reload and publishes a verified Draft review', { timeout: 120_000 }, async t => {
  assertOffline()
  const host = await gitHostFixture(true, {
    'characters/mara.md': record('character', 'mara', 'motivation: Bring the boats home.\n', 'Mara watches the harbr.'),
    'characters/ivo.md': record('character', 'ivo', 'motivation: Protect the fleet.\n', 'Ivo tends the lamp.'),
    'relationships/mara-ivo.md': record('relationship', 'mara-ivo', 'characters: [character.mara, character.ivo]\ninitial: wary\n', 'They watch together.'),
    'creative-direction/harbor.md': foundation.replace('status: proposed', 'status: approved'),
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
    const failures: string[] = []
    page.on('response', response => { if (response.status() >= 400) failures.push(response.status() + ' ' + new URL(response.url()).pathname) })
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
        if (state === 'empty') await auditContrast(page, 'split-' + device + '-' + theme)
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
    const beforeRevision = requests.length
    release()
    await page.getByRole('region', { name: 'Active Trace' }).getByRole('button', { name: 'Checkpoint committed', exact: true }).waitFor()
    // A real revision-changing event must refresh the catalog, then the
    // subsequent planner barrier must remain quiet (no fallback polling).
    const committedSha = execFileSync('git', ['-C', thread.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    await page.getByRole('region', { name: 'Active Trace' }).getByRole('button', { name: 'Checkpoint committed', exact: true }).click()
    if (mobile) await page.getByRole('tab', { name: 'Inspector', exact: true }).click()
    await page.getByText('Committed revision · ' + committedSha.slice(0, 8), { exact: true }).waitFor()
    await page.getByText('Pinned trace', { exact: true }).waitFor()
    assert.ok(requests.slice(beforeRevision).includes(catalog), 'Revision change must refresh the catalog')
    await delay(700)
    const afterRevision = requests.length
    await delay(3600)
    assert.deepEqual(requests.slice(afterRevision).filter(path => path === catalog || path === '/api/threads/' + thread.id + '/turn'), [])
    if (mobile) await page.getByRole('tab', { name: 'Chat', exact: true }).click()
    await page.getByText('Live', { exact: true }).waitFor()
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
    await page.getByRole('button', { name: 'Focus in Graph: mara', exact: true }).click()
    const node = page.locator('.react-flow__node[data-id="character.mara"]')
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
    await page.getByRole('button', { name: 'Open in Explorer' }).click()
    await page.getByText('Mara watches the harbor.', { exact: true }).waitFor()
    await page.getByText('YAML frontmatter', { exact: true }).waitFor()
    await capture('explorer')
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
    await page.getByRole('button', { name: 'Publish', exact: true }).click()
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
    await page.getByRole('region', { name: 'Active Trace' }).getByRole('button', { name: 'Pause', exact: true }).click()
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
    await page.getByRole('region', { name: 'Active Trace' }).getByRole('button', { name: 'Cancel Turn' }).click()
    const cancellation = page.getByRole('alertdialog', { name: 'Confirm cancellation' })
    await cancellation.getByRole('button', { name: 'Confirm Cancel' }).click()
    await page.getByRole('region', { name: 'Settled Trace' }).getByRole('button', { name: /Turn cancelled/ }).waitFor()
    assert.equal(execFileSync('git', ['-C', thread.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), beforeCancel)
    // Managed Story: real discovery, selective Foundation protection and historical rewind/fork.
    async function navigation(name: string) {
      if (mobile) await page.getByRole('button', { name: 'Open Stories and Threads' }).click()
      await page.getByRole('button', { name, exact: true }).click()
    }
    await navigation('New Story')
    await page.getByLabel('Title', { exact: true }).fill('Foundation Story')
    await page.getByRole('button', { name: 'Create', exact: true }).click()
    await page.locator('.chat-header').getByText('Foundation Story', { exact: true }).waitFor()
    await page.getByText('Live', { exact: true }).waitFor()
    const managed = (await store.listStories(user.id)).find(item => item.title === 'Foundation Story')!
    const [main] = await store.listThreads(user.id, managed.id)
    const managedKey = { ownerId: user.id, threadId: main!.id }
    steps.push(
      request => tool(request, 'ask_author', { questions: [{ id: 'setting', prompt: 'Where?' }] }),
      dispatch('Draft Creative Direction', 'standard', 'nt-story-discovery'),
      request => tool(request, 'write', { path: 'creative-direction/harbor.md', content: foundation }),
      pass, finish,
    )
    await send('Develop the harbor Story')
    await author.getByText('Question set', { exact: true }).waitFor()
    const answer = author.getByLabel('Where? — your answer')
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
    await inspectorTab('Timeline')
    const pauseCheckpoint = page.getByRole('article', { name: 'Checkpoint ' + staged.checkpointId })
    await pauseCheckpoint.getByRole('button', { name: 'Rewind', exact: true }).click()
    const rewind = page.getByRole('dialog', { name: 'Rewind Thread' })
    await rewind.getByRole('checkbox', { name: 'Quiet tension.' }).check()
    steps.push(pass, finish)
    await rewind.getByRole('button', { name: 'Approve selected decisions' }).click()
    await rewind.waitFor({ state: 'hidden' })
    await chatTab()
    await completed(2)
    assert.notEqual(gitManaged('rev-parse', 'HEAD'), originalSha)
    assert.match(gitManaged('show', 'HEAD:story/creative-direction/harbor.md'), /id: tone\s+statement: Quiet tension\.\s+origin: agent\s+authority: user-protected/)
    await inspectorTab('Timeline')
    await pauseCheckpoint.getByRole('button', { name: 'Fork', exact: true }).click()
    const fork = page.getByRole('dialog', { name: 'Fork Thread' })
    await fork.getByLabel('Thread title').fill('Alternate Foundation')
    await fork.getByRole('button', { name: 'Create fork' }).click()
    await fork.waitFor({ state: 'hidden' })
    await chatTab()
    await page.locator('.chat-header').getByText('Alternate Foundation', { exact: true }).waitFor()
    await inspectorTab('Timeline')
    await page.getByText('Fork ancestry', { exact: true }).waitFor()
    await capture('timeline')
    assert.equal(steps.length, 0)
    await page.goto(base + '/accounts?error=access_denied')
    await page.getByText('Connected Git Accounts', { exact: true }).waitFor()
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
    if (server.exitCode === null) { server.kill(); await once(server, 'exit') }
    await worker.close()
    saver.db.close()
    await db.shared.close()
  }
})
}

// Local mode boots the unmodified embedded production Web. No model keys or
// injected browser responses are used; the scripted runtime lives only in the
// split-worker tests above.
for (const mobile of [false, true]) {
  const device = mobile ? 'mobile' : 'desktop'
  test('offline local Web (' + device + '): lifecycle, native Inspector and Settings', { timeout: 90_000 }, async t => {
    assertOffline()
    const root = await mkdtemp(join(tmpdir(), 'studio-ui-local-'))
    const source = join(root, 'repo')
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
      STUDIO_AUTH_MODE: 'local', STUDIO_DATA_DIR: join(root, 'data'), HOST: '127.0.0.1', PORT: new URL(base).port,
    }, stdio: ['ignore', 'pipe', 'pipe'] })
    let logs = ''
    server.stdout.on('data', chunk => { logs += chunk })
    server.stderr.on('data', chunk => { logs += chunk })
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
    try {
      for (let i = 0; i < 100; i++) {
        try { if ((await fetch(base)).ok) break } catch {}
        if (i === 99) throw new Error('Local Studio did not start')
        await delay(100)
      }
      browser = await chromium.launch({ headless: true })
      const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 }, colorScheme: 'dark' })
      page.setDefaultTimeout(10000)
      const errors: string[] = [], outside: string[] = []
      page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
      page.on('pageerror', error => errors.push(error.message))
      const failures: string[] = []
      page.on('response', response => { if (response.status() >= 400) failures.push(response.status() + ' ' + response.url()) })
      page.on('request', request => { if (new URL(request.url()).origin !== base && /^https?:/.test(request.url())) outside.push(request.url()) })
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
        if (mobile) await page.getByRole('button', { name: 'Open Stories and Threads' }).click()
        await page.getByRole('button', { name, exact: true }).click()
      }
      const header = page.locator('.chat-header')
      const composer = page.getByLabel('Author prompt')
      await page.goto(base)
      await page.getByText('Select or create a Story', { exact: true }).waitFor()
      await capture('empty')
      await nav('New Story')
      await page.getByLabel('Title', { exact: true }).fill('Managed Story')
      await page.getByRole('button', { name: 'Create', exact: true }).click()
      await header.getByText('Managed Story', { exact: true }).waitFor()
      await page.getByText('Live', { exact: true }).waitFor()
      await nav('New Thread')
      await page.getByLabel('Title', { exact: true }).fill('Alternate')
      await page.getByRole('button', { name: 'Create', exact: true }).click()
      await header.getByText('Alternate', { exact: true }).waitFor()
      await nav('Main')
      await header.getByText('Main', { exact: true }).waitFor()
      await nav('Alternate')
      await header.getByText('Alternate', { exact: true }).waitFor()
      await page.getByRole('button', { name: 'Rename Thread' }).click()
      await page.getByLabel('Title', { exact: true }).fill('Renamed')
      await page.getByRole('button', { name: 'Save', exact: true }).click()
      await header.getByText('Renamed', { exact: true }).waitFor()
      const deleteButton = page.getByRole('button', { name: 'Delete Thread', exact: true })
      await deleteButton.focus()
      await deleteButton.press('Enter')
      const alert = page.getByRole('alertdialog', { name: 'Delete Renamed?' })
      await alert.waitFor()
      await page.keyboard.press('Escape')
      await alert.waitFor({ state: 'hidden' })
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Delete Thread')
      await page.getByRole('button', { name: 'Archive Thread' }).click()
      await header.getByText('Main', { exact: true }).waitFor()
      await deleteButton.click()
      await page.getByRole('alertdialog').getByRole('button', { name: 'Delete Thread' }).click()
      await header.getByText('No Thread selected', { exact: true }).waitFor()
      await nav('New Story')
      await page.getByRole('radio', { name: 'Connect local Git repository' }).click()
      await page.getByLabel('Title', { exact: true }).fill('Connected Story')
      await page.getByLabel('Absolute repository path').fill(source)
      await page.getByLabel('Story subdirectory (optional)').fill('story')
      await page.getByRole('button', { name: 'Create', exact: true }).click()
      await header.getByText('Connected Story', { exact: true }).waitFor()
      await page.getByText('Live', { exact: true }).waitFor()
      await nav('Managed Story')
      await header.getByText('Managed Story', { exact: true }).waitFor()
      await nav('Connected Story')
      await header.getByText('Connected Story', { exact: true }).waitFor()
      await composer.fill('Unsent local draft')
      await capture('active')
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
      await inspector.getByRole('tab', { name: 'Outline' }).click()
      await inspector.getByRole('button', { name: 'Focus in Graph: mara', exact: true }).click()
      await page.locator('.react-flow__edge').first().waitFor({ state: 'attached' })
      await capture('graph')
      await inspector.getByRole('tab', { name: 'Diff' }).click()
      await inspector.getByRole('button', { name: 'Load older commits' }).click()
      await inspector.getByLabel('Diff revision').click()
      await page.getByRole('option', { name: new RegExp('^' + initial.slice(0, 8)) }).click()
      await inspector.getByText('+title: mara', { exact: true }).waitFor()
      await inspector.getByLabel('Diff layout').click()
      await page.getByRole('option', { name: 'Split', exact: true }).click()
      await capture('split-diff')
      await inspector.getByRole('tab', { name: 'Timeline' }).click()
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
      await page.getByRole('button', { name: 'Settings', exact: true }).click()
      const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
      await settings.getByLabel('Model calls', { exact: true }).fill('7')
      await capture('settings')
      await settings.getByRole('button', { name: 'Save settings' }).click()
      await settings.waitFor({ state: 'hidden' })
      assert.equal(await composer.inputValue(), 'Unsent local draft')
      await page.getByRole('button', { name: 'Settings', exact: true }).click()
      assert.equal(await settings.getByLabel('Model calls', { exact: true }).inputValue(), '7')
      await page.keyboard.press('Escape')
      await settings.waitFor({ state: 'hidden' })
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
      await page.getByText('Live', { exact: true }).waitFor()
      assert.deepEqual(outside, [])
      assert.deepEqual(errors, [], JSON.stringify(failures))
      assert.equal(git('status', '--porcelain'), '')
    } catch (error) {
      throw new Error('Local UI proof failed: ' + String(error) + '\n' + logs, { cause: error })
    } finally {
      await browser?.close()
      if (server.exitCode === null) { server.kill(); await once(server, 'exit') }
      await rm(root, { recursive: true, force: true })
    }
  })
}
