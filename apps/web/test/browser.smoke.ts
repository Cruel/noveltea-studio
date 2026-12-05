import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, type Request as BrowserRequest } from 'playwright'
import Database from 'better-sqlite3'
import { newTrace, projectTrace } from '../src/lib/turn-trace'
import type { TurnEvent } from '@noveltea/engine'

import { openGeneralSettings, railAction } from './shell-fixture'

async function freePort() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  await new Promise<void>(resolve => server.close(() => resolve()))
  return address.port
}

test('production Web shell creates, switches, renames, archives and deletes Threads; connects a local Story', { timeout: 90_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-browser-'))
  const port = await freePort()
  const base = 'http://127.0.0.1:' + port
  const env = { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: join(dir, 'pi'),
    PI_OFFLINE: '1', STUDIO_AUTH_MODE: 'local', DATABASE_URL: '', STUDIO_DATA_DIR: join(dir, 'data'), STUDIO_GIT_CACHE_DIR: join(dir, 'git'), PORT: String(port), HOST: '127.0.0.1' }
  const server = spawn(process.execPath, ['.output/server/index.mjs'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let logs = ''
  server.stdout.on('data', data => { logs += data })
  server.stderr.on('data', data => { logs += data })
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  try {
    let ready = false
    for (let i = 0; i < 100; i++) {
      try {
        const db = new Database(join(dir, 'data', 'studio.sqlite'), { readonly: true, fileMustExist: true })
        try {
          if (db.prepare("select id from users where id = 'local-admin'").get()) { ready = true; break }
        } finally { db.close() }
      } catch {}
      await delay(100)
    }
    assert.ok(ready, 'Local admin was not seeded before the first request: ' + logs)
    browser = await chromium.launch({ headless: true })
    const page = await browser.newPage()
    await page.addInitScript(`
      (() => {
        const nativeFetch = window.fetch.bind(window);
        const sources = new Map();
        window.fetch = async (input, init) => {
          const response = await nativeFetch(input, init);
          const url = String(input);
          if (!url.endsWith('/events') || !response.ok || !response.body) return response;
          let controller;
          const transform = new TransformStream({
            start(value) { controller = value; sources.set(url, value); },
            transform(chunk, value) { value.enqueue(chunk); },
            flush() { if (sources.get(url) === controller) sources.delete(url); },
          });
          init?.signal?.addEventListener('abort', () => {
            if (sources.get(url) === controller) sources.delete(url);
          }, { once: true });
          return new Response(response.body.pipeThrough(transform), { headers: response.headers, status: response.status });
        };
        const emit = (threadId, event, payload) => {
          for (const [url, controller] of sources) if (url.endsWith('/' + threadId + '/events'))
            controller.enqueue(new TextEncoder().encode('event: ' + event + '\\ndata: ' + JSON.stringify(payload) + '\\n\\n'));
        };
        window.emitTestProgress = (threadId, payload) => emit(threadId, 'progress', payload);
        window.emitTestSnapshot = (threadId, payload) => emit(threadId, 'snapshot', payload);
      })()
    `)
    page.setDefaultTimeout(5000)
    let eventRequests = 0
    page.on('request', req => { if (new URL(req.url()).pathname.endsWith('/events')) eventRequests++ })
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(base)
    await page.getByRole('heading', { name: 'Dashboard', exact: true }).waitFor()
    await page.getByText('No Turns running.', { exact: true }).waitFor()
    await page.getByRole('button', { name: 'New Story', exact: true }).click()
    await page.getByLabel('Title', { exact: true }).fill('My managed Story')
    await page.getByRole('button', { name: 'Create', exact: true }).click()
    await page.getByRole('link', { name: 'My managed Story', exact: true }).waitFor()
    assert.equal(await page.getByRole('link', { name: 'My managed Story', exact: true }).getAttribute('aria-description'), 'Studio-managed repository')
    await page.getByRole('link', { name: 'Main', exact: true }).waitFor()
    const firstThreadURL = new URL(page.url()).pathname
    const headers = page.locator('.workspace-panes .pane-header')
    assert.equal(await headers.count(), 3)
    const headerBoxes = await headers.evaluateAll(elements => elements.map(el => {
      const { top, height } = el.getBoundingClientRect()
      return { top, height }
    }))
    assert.deepEqual(headerBoxes, Array.from({ length: 3 }, () => ({ top: 0, height: 40 })))
    assert.equal(await page.locator('.studio-header, .workspace-navigation').count(), 0)
    assert.equal(await page.locator('.chat').getByRole('button', { name: 'Archive Story' }).count(), 0)
    const rail = page.getByRole('navigation', { name: 'Studio navigation' })
    await rail.getByRole('link', { name: 'Dashboard', exact: true }).waitFor()
    await rail.getByRole('link', { name: 'Repositories', exact: true }).waitFor()
    await rail.getByRole('button', { name: 'Account', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Settings', exact: true }).waitFor()
    assert.equal(await page.getByRole('menuitem', { name: 'Sign out' }).count(), 0)
    await page.keyboard.press('Escape')
    const sidebarResize = page.getByRole('separator', { name: 'Resize sidebar' })
    const handle = (await sidebarResize.boundingBox())!
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2)
    await page.mouse.down()
    await page.mouse.move(handle.x + handle.width / 2 + 40, handle.y + handle.height / 2, { steps: 4 })
    await page.mouse.up()
    assert.equal(await sidebarResize.getAttribute('aria-valuenow'), '280')
    const layoutComposer = page.getByRole('textbox', { name: 'Author prompt' })
    await layoutComposer.fill('Layout witness')
    await page.getByRole('button', { name: 'Maximize Inspector' }).click()
    assert.equal(await layoutComposer.isVisible(), false)
    await page.getByRole('button', { name: 'Restore Inspector' }).click()
    assert.equal(await layoutComposer.inputValue(), 'Layout witness')
    await page.getByRole('button', { name: 'Collapse Inspector' }).click()
    assert.equal(await page.getByRole('button', { name: 'Expand Inspector' }).getAttribute('aria-expanded'), 'false')
    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByRole('tab', { name: 'Inspector', exact: true }).click()
    await page.getByRole('tab', { name: 'Chat', exact: true }).click()
    assert.equal(await layoutComposer.inputValue(), 'Layout witness')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth === document.documentElement.clientWidth))
    await page.getByRole('button', { name: 'Open Stories and Threads' }).click()
    const drawer = page.getByRole('dialog', { name: 'Stories and Threads' })
    await drawer.getByRole('link', { name: 'Dashboard', exact: true }).waitFor()
    await drawer.getByRole('button', { name: 'Account', exact: true }).waitFor()
    await drawer.getByRole('button', { name: 'Close navigation' }).click()
    await page.setViewportSize({ width: 1280, height: 720 })
    await page.getByRole('button', { name: 'Expand Inspector' }).click()
    assert.equal(await sidebarResize.getAttribute('aria-valuenow'), '280')
    await layoutComposer.fill('')
    await page.getByRole('link', { name: /^(Dashboard|NovelTea Studio home)$/ }).click()
    const recentThread = page.getByRole('region', { name: 'Recent Threads' }).getByRole('link', { name: /Main My managed Story Last opened/ })
    await recentThread.waitFor()
    assert.equal(await recentThread.getAttribute('href'), firstThreadURL)
    const dashboardRequests: string[] = []
    const track = (req: BrowserRequest) => dashboardRequests.push(new URL(req.url()).pathname)
    page.on('request', track)
    await page.waitForTimeout(800)
    dashboardRequests.length = 0
    await page.waitForTimeout(3600)
    page.off('request', track)
    assert.deepEqual(dashboardRequests.filter(path => path.startsWith('/_serverFn/') || path.startsWith('/api/threads/')), [])
    await page.getByRole('region', { name: 'Stories', exact: true }).getByRole('link', { name: 'View all' }).click()
    await page.waitForURL(url => /^\/stories\/?$/.test(url.pathname))
    await page.getByRole('heading', { name: 'Stories', exact: true }).waitFor()
    await page.getByLabel('Search Stories').fill('My managed')
    await page.getByRole('link', { name: /My managed Story/ }).click()
    await page.waitForURL(base + firstThreadURL)
    // Actual production GET + SSE endpoints must be reachable.
    await page.locator('.composer:not(:has([role="status"]))').waitFor()
    // The real workspace must preserve the composer through mobile navigation.
    const composer = page.getByRole('textbox', { name: 'Author prompt' })
    await composer.fill('Unsent mobile draft')
    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByRole('tab', { name: 'Inspector', exact: true }).click()
    await composer.waitFor({ state: 'hidden' })
    await page.getByRole('tab', { name: 'Chat', exact: true }).click()
    assert.equal(await composer.inputValue(), 'Unsent mobile draft')
    await page.getByRole('button', { name: 'Open Stories and Threads' }).click()
    await page.getByRole('dialog', { name: 'Stories and Threads' }).getByRole('link', { name: 'Main', exact: true }).click()
    assert.equal(await composer.inputValue(), 'Unsent mobile draft')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth))
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.getByRole('button', { name: 'Collapse sidebar' }).click()
    await page.getByRole('button', { name: 'Expand sidebar' }).click()
    const separator = page.getByRole('separator', { name: 'Resize Chat and Inspector' })
    await separator.focus()
    await page.keyboard.press('Home')
    assert.equal(await separator.getAttribute('aria-valuenow'), '30')
    await page.keyboard.press('End')
    assert.equal(await separator.getAttribute('aria-valuenow'), '70')
    const bounds = await separator.boundingBox()
    assert.ok(bounds)
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
    await page.mouse.down()
    await page.mouse.move(bounds.x - 100, bounds.y + bounds.height / 2)
    await page.mouse.up()
    assert.ok(Number(await separator.getAttribute('aria-valuenow')) < 70)
    await openGeneralSettings(page)
    await page.getByRole('tab', { name: 'Appearance' }).click()
    await page.getByRole('radio', { name: 'light' }).click()
    assert.equal(await page.locator('html').evaluate(el => el.classList.contains('dark')), false)
    await page.getByRole('link', { name: 'Back to workspace' }).click()
    assert.equal(await composer.inputValue(), 'Unsent mobile draft')
    await page.reload()
    assert.equal(await page.locator('html').evaluate(el => el.classList.contains('dark')), false)
    await page.locator('.composer:not(:has([role="status"]))').waitFor()
    assert.ok(await page.evaluate(() => document.documentElement.scrollHeight <= document.documentElement.clientHeight))
    const db = new Database(join(dir, 'data', 'studio.sqlite'), { readonly: true })
    const { id: threadId, storyId } = db.prepare('select id, story_id as storyId from threads').get() as { id: string; storyId: string }
    db.close()
    const storyPath = '/stories/' + storyId
    const mainPath = storyPath + '/' + threadId
    assert.equal(new URL(page.url()).pathname, mainPath)
    const access = (id: string) => {
      const reader = new Database(join(dir, 'data', 'studio.sqlite'), { readonly: true })
      try { return (reader.prepare('select last_accessed_at as at from threads where id = ?').get(id) as { at: string | null }).at }
      finally { reader.close() }
    }
    const initial = await page.evaluate(async id => (await fetch('/api/threads/' + id + '/turn')).json(), threadId)
    assert.deepEqual(initial.messages, [])
    assert.equal(initial.inspection, null)

    // Component contract: drive the actual React composer while a scripted
    // transport supplies snapshots/progress. Real engine coverage is separate.
    const posted: Array<{ objective: string; mode: string }> = []
    const resumed: unknown[] = []
    let snapshot = initial
    let streamConnections = 0
    const endpoint = '**/api/threads/' + threadId
    await page.route(endpoint + '/turn', async route => {
      if (route.request().method() === 'POST') {
        const request = route.request().postDataJSON()
        posted.push(request)
        snapshot = { ...initial, messages: posted.map((prompt, index) => ({
          id: String(index), threadId, ownerId: 'local-admin', kind: 'author_prompt',
          body: prompt.objective, createdAt: '2026-01-01T00:00:00Z', commitSha: null, payloadJson: null,
        })) }
        await route.fulfill({ status: 202 })
      } else if (route.request().method() === 'PATCH') {
        resumed.push(route.request().postDataJSON())
        snapshot = { ...snapshot, inspection: null, busy: false }
        await route.fulfill({ status: 202 })
      } else await route.fulfill({ json: snapshot })
    })
    await page.route(endpoint + '/events', async route => {
      streamConnections++
      const view = snapshot
      await route.fulfill({ status: 200, contentType: 'text/event-stream', body:
        'retry: 100\nevent: snapshot\ndata: ' + JSON.stringify(view) + '\n\n' })
    })
    await page.reload()
    await page.getByLabel('Author prompt').fill('Collaborative prompt')
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await page.getByText('Collaborative prompt', { exact: true }).waitFor()
    await page.getByRole('combobox', { name: 'Creative mode' }).click()
    await page.getByRole('option', { name: 'Autonomous' }).click()
    await page.getByLabel('Author prompt').fill('Autonomous prompt')
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await page.getByText('Autonomous prompt', { exact: true }).waitFor()
    assert.deepEqual(posted, [
      { objective: 'Collaborative prompt', mode: 'collaborative' },
      { objective: 'Autonomous prompt', mode: 'autonomous' },
    ])
    const beforeReconnect = streamConnections
    const traceKey = { ownerId: 'local-admin', threadId }
    let liveTrace = newTrace('browser-live', 'start')
    liveTrace = projectTrace(liveTrace, { ...traceKey, type: 'unit_dispatched', unit: { objective: 'Live work', draftStep: 'step', skills: [] }, plan: [] })
    liveTrace = projectTrace(liveTrace, { ...traceKey, type: 'review_completed', reviewRound: 2, feedback: [] })
    snapshot = { ...snapshot, activeTrace: liveTrace, busy: true, inspection: {
      status: 'active', activeNodes: ['author_unit'], activeUnits: [{ objective: 'Live work' }],
      reviewRound: 2, usage: { calls: 4, tokens: 52, costUsd: 0.04 },
    } }
    await page.getByText('Turn running', { exact: true }).waitFor()
    await page.getByText('Work unit: Live work', { exact: true }).waitFor()
    await page.getByText('Editorial review: Pass · Round 2', { exact: true }).waitFor()
    // The GET refetch can render the new snapshot before the SSE reconnect.
    for (let i = 0; i < 100 && streamConnections <= beforeReconnect; i++) await delay(50)
    assert.ok(streamConnections > beforeReconnect, 'Expected SSE reconnect')
    assert.equal(await page.getByText('Collaborative prompt', { exact: true }).count(), 1)
    assert.equal(await page.getByText('Autonomous prompt', { exact: true }).count(), 1)
    await page.reload()
    await page.getByText('Turn running', { exact: true }).waitFor()
    assert.equal(await page.getByText('Autonomous prompt', { exact: true }).count(), 1)
    // Reload into a durable Foundation pause and exercise the actual card,
    // staged Diff tab jump, and checkpoint-bound PATCH request.
    const baseSha = 'a'.repeat(40)
    const draftSha = 'b'.repeat(40)
    // A long Question set must grow inside the transcript rather than be
    // clipped by its card. The composer stays visible while scrolling.
    snapshot = { ...snapshot, activeTrace: null, busy: false, inspection: {
      status: 'paused', checkpointId: 'questions-checkpoint', commitSha: baseSha,
      activeNodes: [], activeUnits: [], usage: { calls: 4, tokens: 52, costUsd: 0.04, elapsedMs: 100 },
      pendingAuthorPrompt: { kind: 'question_set', summary: 'Discovery', allowDelegateRemaining: true,
        questions: Array.from({ length: 12 }, (_, i) => ({
          id: 'question-' + i, prompt: 'Question ' + (i + 1),
          options: [{ id: 'first', label: 'First option', description: 'A detailed description for the author.' }],
          allowFreeText: true, allowDelegation: true,
        })),
      },
    } }
    await page.reload()
    const questionCard = page.getByRole('region', { name: 'Author interaction' })
    const transcript = page.locator('.transcript')
    const submitAnswers = page.getByRole('button', { name: 'Submit answers' })
    await questionCard.waitFor()
    for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(size)
      assert.ok(await questionCard.evaluate(el => el.scrollHeight <= el.clientHeight + 1), 'Question card clips its content')
      await transcript.evaluate(el => { el.scrollTop = 0 })
      await transcript.hover()
      await page.mouse.wheel(0, 10000)
      await page.waitForFunction(() => {
        const el = document.querySelector('.transcript')!
        return el.scrollHeight > el.clientHeight && el.scrollTop + el.clientHeight >= el.scrollHeight - 2
      })
      const submitBounds = await submitAnswers.boundingBox()
      const transcriptBounds = await transcript.boundingBox()
      const composerBounds = await composer.boundingBox()
      assert.ok(submitBounds && transcriptBounds && composerBounds)
      assert.ok(submitBounds.y >= transcriptBounds.y && submitBounds.y + submitBounds.height <= transcriptBounds.y + transcriptBounds.height)
      assert.ok(composerBounds.y >= transcriptBounds.y + transcriptBounds.height && composerBounds.y + composerBounds.height <= size.height)
      await page.getByRole('checkbox', { name: 'Delegate remaining questions' }).click()
      assert.equal(await submitAnswers.isEnabled(), true)
      await page.getByRole('checkbox', { name: 'Delegate remaining questions' }).click()
    }
    await page.setViewportSize({ width: 1440, height: 900 })
    snapshot = { ...snapshot, activeTrace: null, busy: false, inspection: {
      status: 'paused', checkpointId: 'foundation-checkpoint', commitSha: baseSha, draftSha,
      activeNodes: [], activeUnits: [], usage: { calls: 4, tokens: 52, costUsd: 0.04, elapsedMs: 100 },
      pendingAuthorPrompt: { kind: 'foundation_approval', summary: 'Approve Creative Direction',
        draftSha, foundationId: 'creative-direction.harbor', foundationTitle: 'Harbor',
        foundationPath: 'creative-direction/harbor.md', direction: [{ label: 'Premise', value: 'A harbor mystery' }],
        decisions: [{ id: 'pace', statement: 'Balanced pacing', origin: 'agent', authority: 'delegated' }],
      },
    } }
    let stagedRevision = draftSha
    await page.route(endpoint + '/turn?stagedDiff=*', async route => {
      assert.equal(new URL(route.request().url()).searchParams.get('stagedDiff'), 'foundation-checkpoint')
      await route.fulfill({ json: { base: baseSha, revision: stagedRevision, files: [{ path: 'creative-direction/harbor.md', patch: '+Balanced pacing' }] } })
    })
    await page.reload()
    await page.getByRole('heading', { name: 'Foundation approval' }).waitFor()
    await page.getByText('A harbor mystery', { exact: false }).waitFor()
    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByRole('tab', { name: 'Chat', exact: true }).waitFor()
    const approval = page.getByRole('checkbox', { name: /Balanced pacing/ })
    await approval.click()
    await page.getByRole('button', { name: /Inspect staged diff/ }).click()
    await page.getByRole('tab', { name: 'Inspector', exact: true, selected: true }).waitFor()
    await page.getByRole('tab', { name: 'Diff', selected: true }).waitFor()
    await page.getByText('+Balanced pacing', { exact: true }).waitFor()
    await page.getByRole('tab', { name: 'Chat', exact: true }).click()
    assert.equal(await approval.getAttribute('aria-checked') === 'true', true)
    // A stale approval must never silently become a generic historical diff.
    stagedRevision = 'c'.repeat(40)
    await page.getByRole('button', { name: /Inspect staged diff/ }).click()
    await page.getByText('Staged revision changed; reload before inspecting', { exact: true }).waitFor()
    assert.equal(await page.getByText('+Balanced pacing', { exact: true }).count(), 0)
    await page.getByRole('button', { name: 'Return to current revision' }).click()
    await page.getByRole('tab', { name: 'Chat', exact: true }).click()
    assert.equal(await approval.getAttribute('aria-checked') === 'true', true)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.getByRole('button', { name: 'Approve selected decisions' }).click()
    await page.getByRole('heading', { name: 'Foundation approval' }).waitFor({ state: 'detached' })
    assert.deepEqual(resumed, [{ checkpointId: 'foundation-checkpoint',
      response: { kind: 'foundation_approval', decision: 'approve', acceptedDecisionIds: ['pace'] } }])
    await page.unroute(endpoint + '/turn?stagedDiff=*')
    await page.unroute(endpoint + '/turn')
    await page.unroute(endpoint + '/events')
    await page.reload()
    await page.locator('.composer:not(:has([role="status"]))').waitFor()
    // Verify unsent draft and selected Thread survive dedicated Settings navigation.
    await composer.fill('Draft survives settings')
    async function assertWorkspacePreserved() {
      await page.locator('.composer:not(:has([role="status"]))').waitFor()
      assert.equal(await composer.inputValue(), 'Draft survives settings')
    }
    const ownerTrigger = page.getByRole('button', { name: 'Account', exact: true })
    await ownerTrigger.getByText('LA', { exact: true }).waitFor()
    await ownerTrigger.click()
    assert.equal(await page.getByRole('menuitem', { name: 'Sign out' }).count(), 0)
    assert.equal(await page.getByRole('menuitem', { name: 'Connected Git Accounts' }).count(), 0)
    await page.keyboard.press('Escape')
    await page.getByRole('menu').waitFor({ state: 'hidden' })
    await openGeneralSettings(page)
    await page.getByLabel('Model calls').fill('9')
    await page.getByRole('tab', { name: 'Appearance' }).click()
    await page.getByRole('link', { name: 'Back to workspace' }).click()
    await page.getByRole('main', { name: 'Settings', exact: true }).waitFor({ state: 'hidden' })
    await assertWorkspacePreserved()
    await openGeneralSettings(page)
    assert.equal(await page.getByRole('tab', { name: 'Role Profiles & Budgets' }).getAttribute('aria-selected'), 'true')
    assert.equal(await page.getByLabel('Model calls').inputValue(), '')
    await page.getByLabel('Model calls').fill('-1')
    await page.getByRole('button', { name: 'Save settings' }).click()
    assert.equal(await page.getByLabel('Model calls').evaluate(el => (el as HTMLInputElement).validity.valid), false)
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()
    await assertWorkspacePreserved()
    const settingsStreams = eventRequests
    const originalComposer = await composer.elementHandle()
    const threadTrigger = page.getByRole('button', { name: 'Thread settings' })
    await threadTrigger.click()
    const threadSheet = page.getByRole('dialog', { name: 'Thread settings' })
    assert.equal(await threadSheet.getAttribute('data-slot'), 'sheet-content')
    await threadSheet.getByLabel('Tokens').fill('-1')
    await threadSheet.getByRole('button', { name: 'Save Thread settings' }).click()
    assert.equal(await threadSheet.getByLabel('Tokens').evaluate(el => (el as HTMLInputElement).validity.valid), false)
    await threadSheet.getByRole('button', { name: 'Reset overrides' }).click()
    await threadSheet.getByRole('button', { name: 'Save Thread settings' }).click()
    await threadSheet.waitFor({ state: 'hidden' })
    assert.equal(await threadTrigger.evaluate(el => el === document.activeElement), true)
    await assertWorkspacePreserved()
    assert.equal(await originalComposer!.evaluate(node => node.isConnected), true)
    assert.equal(eventRequests, settingsStreams, 'Thread settings must not reconnect active SSE subscriptions')
    // Test actual React controls through their accessible UI and persisted server functions.
    await openGeneralSettings(page)
    await page.getByText('No available Pi models.', { exact: false }).waitFor()
    assert.equal(await page.getByRole('button', { name: 'Add Role profile' }).isDisabled(), true)
    await page.getByLabel('Model calls', { exact: true }).fill('7')
    assert.equal(await page.getByRole('tab', { name: 'Model connections' }).count(), 0)
    await page.getByRole('tab', { name: 'Appearance' }).click()
    await page.getByRole('tab', { name: 'Role Profiles & Budgets' }).click()
    assert.equal(await page.getByLabel('Model calls', { exact: true }).inputValue(), '7')
    // Hold the real owner save RPC to exercise Escape while saving from another tab.
    const rpcPattern = '**/_serverFn/**'
    let releaseSave!: () => void
    const saveGate = new Promise<void>(resolve => { releaseSave = resolve })
    await page.route(rpcPattern, async route => {
      if (route.request().method() === 'POST') await saveGate
      await route.continue()
    })
    try {
      const saving = page.waitForRequest(req => new URL(req.url()).pathname.startsWith('/_serverFn/') && req.method() === 'POST')
      await page.getByRole('button', { name: 'Save settings' }).click()
      await saving
      await page.getByRole('tab', { name: 'Appearance' }).click()
      await page.keyboard.press('Escape')
      assert.equal(await page.getByRole('main', { name: 'Settings', exact: true }).isVisible(), true)
    } finally {
      releaseSave()
    }
    await page.getByText('Settings saved.', { exact: true }).waitFor()
    await page.getByRole('link', { name: 'Back to workspace' }).click()
    await page.unroute(rpcPattern)
    await assertWorkspacePreserved()
    await openGeneralSettings(page)
    await page.getByText('No available Pi models.', { exact: false }).waitFor()
    assert.equal(await page.getByLabel('Model calls', { exact: true }).inputValue(), '7')
    // Add a synthetic credential to the isolated Pi directory without any network request.
    await mkdir(join(dir, 'pi'), { recursive: true })
    await writeFile(join(dir, 'pi', 'auth.json'), JSON.stringify({ openai: { type: 'api_key', key: 'studio-test-key' } }))
    await page.getByRole('button', { name: 'Refresh models' }).click()
    const plan = page.getByRole('group', { name: 'Plan & Review', exact: true })
    await plan.getByLabel('Profile name').fill('Planner')
    await page.getByRole('button', { name: 'Add Role profile' }).click()
    const added = page.getByRole('group', { name: 'New profile', exact: true })
    await added.getByLabel('Profile name').fill('Reviewer')
    const reviewer = page.getByRole('group', { name: 'Reviewer', exact: true })
    await reviewer.getByRole('checkbox', { name: 'reviewer', exact: true }).check()
    await reviewer.getByLabel('Specialized scope').fill('reviewer:continuity')
    await reviewer.getByRole('button', { name: 'Assign scope' }).click()
    const model = reviewer.getByRole('combobox', { name: 'Model', exact: true })
    await model.waitFor()
    await model.click()
    await page.getByRole('option').nth(1).waitFor()
    const options = await page.getByRole('option').allTextContents()
    assert.ok(options.length > 1, JSON.stringify(options))
    await page.getByRole('option').nth(1).click()
    const level = reviewer.getByRole('combobox', { name: 'Thinking' })
    await level.click()
    await page.getByRole('option').first().click()
    await page.getByLabel('Tokens', { exact: true }).fill('1234')
    await page.getByLabel('Cost (USD)', { exact: true }).fill('0.5')
    await page.getByRole('button', { name: 'Save settings' }).click()
    await page.getByText('Settings saved.', { exact: true }).waitFor()
    await page.getByRole('link', { name: 'Back to workspace' }).click()
    await page.getByRole('button', { name: 'New Thread for My managed Story', exact: true }).waitFor()
    await page.reload()
    await openGeneralSettings(page)
    await page.getByRole('group', { name: 'Reviewer', exact: true }).getByRole('button', { name: 'Remove scope reviewer:continuity' }).waitFor()
    assert.equal(await page.getByLabel('Tokens', { exact: true }).inputValue(), '1234')
    assert.equal(await page.getByRole('group', { name: 'Reviewer', exact: true }).getByRole('combobox', { name: 'Model' }).locator('[data-slot=select-value]').textContent(), options[1])
    // Merge Reviewer back into Planner and delete its profile.
    await page.getByRole('group', { name: 'Planner', exact: true }).getByRole('checkbox', { name: 'reviewer', exact: true }).check()
    await page.getByRole('group', { name: 'Reviewer', exact: true }).getByRole('button', { name: 'Delete profile' }).click()
    await page.getByRole('button', { name: 'Save settings' }).click()
    await page.getByText('Settings saved.', { exact: true }).waitFor()
    await page.getByRole('link', { name: 'Back to workspace' }).click()
    await page.getByRole('button', { name: 'Thread settings' }).click()
    await page.getByRole('dialog', { name: 'Thread settings' }).getByRole('combobox', { name: 'Creative mode' }).click()
    await page.getByRole('option', { name: 'Autonomous', exact: true }).click()
    await page.getByRole('checkbox', { name: 'Override Role profiles' }).check()
    await page.getByRole('group', { name: 'Author', exact: true }).getByLabel('Profile name').fill('Thread Author')
    await page.getByLabel('Tokens', { exact: true }).fill('0')
    await page.getByRole('button', { name: 'Save Thread settings' }).click()
    await page.locator('.composer').getByRole('combobox', { name: 'Creative mode' }).filter({ hasText: 'Autonomous' }).waitFor()
    await page.reload()
    await page.getByRole('button', { name: 'Thread settings' }).click()
    assert.equal(await page.getByRole('dialog', { name: 'Thread settings' }).getByRole('combobox', { name: 'Creative mode' }).locator('[data-slot=select-value]').textContent(), 'Autonomous')
    assert.equal(await page.getByLabel('Tokens', { exact: true }).inputValue(), '0')
    await page.getByRole('group', { name: 'Thread Author', exact: true }).waitFor()
    await page.getByRole('button', { name: 'Reset overrides' }).click()
    await page.getByRole('button', { name: 'Save Thread settings' }).click()
    await page.getByRole('button', { name: 'New Thread for My managed Story', exact: true }).waitFor()
    await page.getByRole('button', { name: 'New Thread for My managed Story', exact: true }).click()
    await page.getByLabel('Title', { exact: true }).fill('Alternate')
    await page.getByRole('button', { name: 'Create', exact: true }).click()
    await page.getByRole('link', { name: 'Alternate', exact: true }).waitFor()
    const alternatePath = (await page.getByRole('link', { name: 'Alternate', exact: true }).getAttribute('href'))!
    const alternateId = alternatePath.split('/').at(-1)!
    await page.waitForURL(base + alternatePath)
    await page.goBack()
    await page.waitForURL(base + mainPath)
    await page.goForward()
    await page.waitForURL(base + alternatePath)
    await page.reload()
    await page.waitForURL(base + alternatePath)
    const otherDevice = await browser.newPage()
    try {
      await otherDevice.goto(base + storyPath)
      await otherDevice.waitForURL(base + alternatePath)
      await otherDevice.goto(base + alternatePath + '?tab=files&file=characters%2Fmissing.md')
      await otherDevice.getByText('This record or file is no longer available in the current revision.').waitFor()
      await otherDevice.goto(base + alternatePath + '?tab=read&route=' + encodeURIComponent('xxh3-128:' + 'f'.repeat(32)))
      await otherDevice.getByText(/This reading route is no longer available/).waitFor()
      await otherDevice.getByRole('link', { name: 'Main', exact: true }).click()
      await otherDevice.waitForURL(base + mainPath + '?tab=read')
      await otherDevice.getByRole('tab', { name: 'Read', selected: true }).waitFor()
      await otherDevice.goBack()
      await otherDevice.getByText(/This reading route is no longer available/).waitFor()
      await otherDevice.goto(base + alternatePath + '?tab=files&file=..%2Fsecret.md')
      await otherDevice.getByText(/Invalid Inspector parameters: file/).waitFor()
      await otherDevice.goto(base + storyPath + '/' + randomUUID())
      await otherDevice.getByRole('alert').filter({ hasText: 'Thread not found or inaccessible' }).waitFor()
      await otherDevice.goto(base + '/stories/' + randomUUID() + '/' + alternateId)
      await otherDevice.getByRole('alert').filter({ hasText: 'Thread not found or inaccessible' }).waitFor()
    } finally { await otherDevice.close() }
    const accessedBeforeRename = access(alternateId)
    assert.ok(accessedBeforeRename)
    await railAction(page, 'Thread', 'Alternate', 'Rename')
    await page.getByLabel('Title', { exact: true }).fill('Revision')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await page.getByRole('link', { name: 'Revision', exact: true }).waitFor()
    await page.getByRole('dialog', { name: 'Rename Thread' }).waitFor({ state: 'hidden' })
    assert.equal(access(alternateId), accessedBeforeRename)
    await railAction(page, 'Thread', 'Revision', 'Archive')
    await page.getByRole('link', { name: 'Revision', exact: true }).waitFor({ state: 'detached' })
    await page.waitForURL(base + mainPath)
    await page.goto(base + alternatePath)
    assert.equal(await page.getByLabel('Author prompt', { exact: true }).count(), 0)
    await railAction(page, 'Thread', 'Revision', 'Restore', true)
    await railAction(page, 'Thread', 'Revision', 'Archive')
    await page.waitForURL(base + mainPath)
    await page.getByRole('link', { name: 'Main', exact: true }).click()
    await railAction(page, 'Thread', 'Main', 'Delete')
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete Thread' }).click()
    await page.getByRole('link', { name: 'Main', exact: true }).waitFor({ state: 'detached' })
    await page.waitForURL(base + storyPath)
    await page.getByRole('button', { name: 'Create a Thread' }).waitFor()

    const local = join(dir, 'local')
    await mkdir(join(local, 'story', 'characters'), { recursive: true })
    const git = (...args: string[]) => execFileSync('git', args, { cwd: local, encoding: 'utf8' })
    git('init', '-b', 'main')
    const record = (title: string) => `---
schema: '0.1'
type: character
id: character.ada
title: ${title}
status: draft
decisions: []
motivation: Protect the harbor.
initial_knowledge: []
---
# ${title}
${Array.from({ length: 35 }, (_, i) => '\nParagraph ' + (i + 1) + ': A long Story record should remain readable when the Inspector is narrow.\n').join('')}
End of character record.
`
    await writeFile(join(local, 'story', 'characters', 'ada.md'), record('Original Ada'))
    git('add', '.')
    git('-c', 'user.name=Test', '-c', 'user.email=test@local.invalid', 'commit', '-m', 'Initial')
    const initialSha = git('rev-parse', 'HEAD').trim()
    for (let i = 0; i < 105; i++) git('-c', 'user.name=Test', '-c', 'user.email=test@local.invalid', 'commit', '--allow-empty', '-m', 'Pre-attachment commit ' + i)
    await writeFile(join(local, 'story', 'characters', 'ada.md'), 'dirty')
    await page.getByRole('link', { name: 'Repositories', exact: true }).click()
    await page.getByRole('link', { name: 'Add repository', exact: true }).click()
    await page.getByLabel('Absolute Git repository path').fill(local)
    await page.getByRole('button', { name: 'Register local repository' }).click()
    await page.getByRole('heading', { name: local, exact: true }).waitFor()
    await page.getByRole('link', { name: /^(Dashboard|NovelTea Studio home)$/ }).click()
    await page.getByRole('button', { name: 'New Story', exact: true }).click()
    await page.getByLabel('Title', { exact: true }).fill('Connected Story')
    await page.getByRole('combobox', { name: 'Repository' }).click()
    await page.getByRole('option', { name: local, exact: true }).click()
    await page.getByLabel('Import existing local Story').check()
    await page.getByLabel('Story subdirectory (optional)').fill('story')
    await page.getByRole('button', { name: 'Import', exact: true }).click()
    await page.getByRole('link', { name: 'Connected Story', exact: true }).waitFor()
    assert.equal(await page.getByRole('link', { name: 'Connected Story', exact: true }).getAttribute('aria-description'), 'Connected local repository')
    await page.getByRole('link', { name: 'Main', exact: true }).waitFor()
    const inspector = page.getByRole('region', { name: 'Story inspector' })
    await inspector.getByRole('button', { name: /^Original Ada/ }).click()
    await inspector.getByRole('heading', { name: 'Original Ada', exact: true }).waitFor()
    await inspector.getByText('YAML frontmatter', { exact: true }).waitFor()
    const fileUrl = new URL(page.url())
    assert.equal(fileUrl.searchParams.get('tab'), 'files')
    assert.equal(fileUrl.searchParams.get('record'), 'character.ada')
    assert.equal(fileUrl.searchParams.get('file'), 'characters/ada.md')
    const connectedThread = fileUrl.pathname.split('/').at(-1)!
    const enteredAt = access(connectedThread)
    await page.goBack()
    await inspector.getByRole('tab', { name: 'Outline', selected: true }).waitFor()
    await page.goForward()
    await inspector.getByRole('heading', { name: 'Original Ada', exact: true }).waitFor()
    assert.equal(page.url(), fileUrl.href)
    assert.equal(access(connectedThread), enteredAt)
    const inspectorPane = page.locator('#workspace-inspector')
    const explorerReader = inspectorPane.locator('.story-reader')
    const recordEnd = explorerReader.getByText('End of character record.', { exact: true })
    for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(size)
      if (size.width < 900) await page.getByRole('tab', { name: 'Inspector', exact: true }).click()
      const panel = inspectorPane.getByRole('tabpanel', { name: 'Files' })
      await panel.waitFor()
      assert.ok(await explorerReader.evaluate(el => el.scrollHeight > el.clientHeight && getComputedStyle(el).overflowY === 'auto'), 'Files reader must own its scroll surface')
      const bar = inspectorPane.locator('.inspector-header')
      const before = await bar.boundingBox()
      await explorerReader.hover()
      await page.mouse.wheel(0, 10000)
      await page.waitForFunction(() => {
        const end = document.querySelector('.story-reader .markdown-source p:last-child')
        const pane = document.querySelector('#workspace-inspector')
        if (!end || !pane) return false
        const r = end.getBoundingClientRect()
        const bounds = pane.getBoundingClientRect()
        return r.top >= bounds.top && r.bottom <= bounds.bottom
      })
      assert.ok(await recordEnd.isVisible())
      assert.deepEqual(await bar.boundingBox(), before, 'Inspector tabs moved while scrolling')
      await page.mouse.wheel(0, -10000)
    }
    await page.setViewportSize({ width: 1440, height: 900 })
    await inspector.getByRole('tab', { name: 'Diff' }).click()
    const revisionPicker = inspector.getByLabel('Diff revision')
    await inspector.getByRole('button', { name: 'Load older commits' }).waitFor()
    await revisionPicker.click()
    await page.getByRole('listbox').waitFor()
    assert.equal(await page.getByRole('option', { name: new RegExp('^' + initialSha.slice(0, 8)) }).count(), 0)
    await page.keyboard.press('Escape')
    await page.getByRole('listbox').waitFor({ state: 'hidden' })
    await inspector.getByRole('button', { name: 'Load older commits' }).click()
    await revisionPicker.click()
    await page.getByRole('option', { name: new RegExp('^' + initialSha.slice(0, 8)) }).click()
    await inspector.getByText('+title: Original Ada', { exact: true }).waitFor()
    assert.equal(new URL(page.url()).searchParams.get('tab'), 'diff')
    assert.equal(new URL(page.url()).searchParams.get('rev'), initialSha)
    assert.equal(access(connectedThread), enteredAt)
    const header = inspectorPane.locator('.inspector-header:visible')
    assert.equal(await header.count(), 1)
    assert.equal((await header.boundingBox())?.height, 40)
    assert.equal(await header.getByRole('tab').count(), 6)
    assert.ok(await header.getByRole('button', { name: 'Return to current revision' }).isVisible())
    assert.ok(await header.getByRole('button', { name: 'Collapse Inspector' }).isVisible())
    assert.ok(await header.getByRole('button', { name: 'Maximize Inspector' }).isVisible())
    assert.ok(await header.locator('[data-slot=badge]').getAttribute('title').then(title => title?.endsWith(initialSha)))

    await inspector.getByLabel('Diff layout').click()
    await page.getByRole('option', { name: 'Split', exact: true }).click()
    await inspector.getByText('+title: Original Ada', { exact: true }).waitFor()
    // The Inspector's diff palette must respond to the shared appearance preference.
    const addition = inspector.getByText('+title: Original Ada', { exact: true })
    await page.evaluate(() => {
      localStorage.setItem('studio.appearance', 'dark')
      window.dispatchEvent(new StorageEvent('storage', { key: 'studio.appearance', newValue: 'dark' }))
    })
    await page.locator('html.dark').waitFor()
    const darkColor = await addition.evaluate(element => getComputedStyle(element).color)
    const scrollbarStyles = () => page.locator('.transcript, .inspector-content:not([hidden])').evaluateAll(elements =>
      elements.map(element => ({ width: getComputedStyle(element).scrollbarWidth, color: getComputedStyle(element).scrollbarColor })))
    const darkScrollbars = await scrollbarStyles()
    assert.equal(darkScrollbars.length, 2)
    assert.ok(darkScrollbars.every(style => style.width === 'thin' && style.color !== 'auto'))
    await page.evaluate(() => {
      localStorage.setItem('studio.appearance', 'light')
      window.dispatchEvent(new StorageEvent('storage', { key: 'studio.appearance', newValue: 'light' }))
    })
    await page.locator('html:not(.dark)').waitFor()
    const lightColor = await addition.evaluate(element => getComputedStyle(element).color)
    assert.notEqual(darkColor, lightColor)
    const lightScrollbars = await scrollbarStyles()
    assert.ok(lightScrollbars.every((style, i) => style.width === 'thin' && style.color !== darkScrollbars[i]!.color))
    await inspector.getByRole('tab', { name: 'Outline' }).click()
    await inspector.getByRole('button', { name: 'Focus in Graph: Original Ada' }).click()
    await inspector.getByRole('tab', { name: 'Graph', selected: true }).waitFor()
    assert.equal(new URL(page.url()).searchParams.get('tab'), 'graph')
    assert.equal(new URL(page.url()).searchParams.get('record'), 'character.ada')
    await page.goBack()
    await inspector.getByRole('tab', { name: 'Outline', selected: true }).waitFor()
    await page.goForward()
    await inspector.getByRole('tab', { name: 'Graph', selected: true }).waitFor()
    assert.equal(access(connectedThread), enteredAt)
    const adaNode = inspector.locator('.react-flow__node[data-id="character.ada"]')
    await adaNode.waitFor()
    const canvas = inspector.locator('.story-graph-canvas')
    const originalCanvasHeight = (await canvas.boundingBox())!.height
    await page.setViewportSize({ width: 1440, height: 1100 })
    await page.waitForFunction(height => (document.querySelector('.story-graph-canvas')?.getBoundingClientRect().height ?? 0) > height + 100, originalCanvasHeight)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.waitForFunction(height => Math.abs((document.querySelector('.story-graph-canvas')?.getBoundingClientRect().height ?? 0) - height) < 2, originalCanvasHeight)
    await adaNode.click()
    await inspector.getByRole('button', { name: 'Open in Files' }).click()
    await inspector.getByRole('heading', { name: 'Original Ada', exact: true }).waitFor()
    await inspector.getByRole('tab', { name: 'Outline' }).click()
    await inspector.getByRole('button', { name: /^Original Ada/ }).click()
    await inspector.getByRole('heading', { name: 'Original Ada', exact: true }).waitFor()
    await inspector.getByRole('tab', { name: 'History' }).click()
    await inspector.getByText('No checkpoints yet.', { exact: false }).waitFor()
    await page.evaluate(() => {
      localStorage.setItem('studio.appearance', 'dark')
      window.dispatchEvent(new StorageEvent('storage', { key: 'studio.appearance', newValue: 'dark' }))
    })
    await page.locator('html.dark').waitFor()

    // Drive the real inspector query against the isolated Thread repository.
    // The transport fixture emits the same checkpoint event as StoryEngine.
    const inspectionDb = new Database(join(dir, 'data', 'studio.sqlite'), { readonly: true })
    const inspected = inspectionDb.prepare("select id, worktree_path as path from threads where story_id = (select id from stories where title = 'Connected Story')").get() as { id: string; path: string }
    inspectionDb.close()
    // Keep an actual production SSE connection open while injecting an active
    // snapshot and transient progress. Neither panel should refetch during a
    // period exceeding both of the former active-Turn polling intervals.
    await inspector.getByRole('tab', { name: 'Outline' }).click()
    await page.locator('.composer:not(:has([role="status"]))').waitFor()
    const idleView = await page.evaluate(async id => (await fetch('/api/threads/' + id + '/turn')).json(), inspected.id)
    let progressTrace = newTrace('injected-live', 'start')
    const progressVersion = { ...idleView.traceVersion, sequence: idleView.traceVersion.sequence + 1 }
    await page.evaluate(({ id, view }) => {
      const emit = (window as unknown as { emitTestSnapshot: (id: string, payload: unknown) => void }).emitTestSnapshot
      emit(id, { ...view, busy: true })
    }, { id: inspected.id, view: { ...idleView, activeTrace: progressTrace, traceVersion: progressVersion } })
    await page.getByText('Turn running', { exact: true }).waitFor()
    const unexpectedRequests: string[] = []
    const recordRequest = (request: BrowserRequest) => {
      if (['fetch', 'xhr'].includes(request.resourceType())) unexpectedRequests.push(request.url())
    }
    page.on('request', recordRequest)
    try {
      const key = { threadId: inspected.id, ownerId: 'local-admin' }
      const usage = { calls: 2, tokens: 73, costUsd: 0.04, elapsedMs: 100 }
      const events: TurnEvent[] = [
        { ...key, type: 'node_started', node: 'independent_review', lens: 'continuity' },
        { ...key, type: 'review_completed', reviewRound: 3, feedback: [] },
        { ...key, type: 'usage_updated', delta: usage, total: usage },
      ]
      const frames = events.map((event, i) => {
        progressTrace = projectTrace(progressTrace, event)
        return { ...event, activeTrace: progressTrace, traceVersion: { ...progressVersion, sequence: progressVersion.sequence + i + 1 } }
      })
      await page.evaluate(({ id, frames }) => {
        const emit = (window as unknown as { emitTestProgress: (id: string, payload: unknown) => void }).emitTestProgress
        for (const frame of [...frames, frames.at(-1)]) emit(id, frame)
      }, { id: inspected.id, frames })
      await page.getByText('independent review · continuity', { exact: true }).waitFor()
      await page.getByText('Editorial review: Pass · Round 3', { exact: true }).waitFor()
      await page.getByText(/2 calls · 73 tokens/).waitFor()
      await delay(3100)
      assert.deepEqual(unexpectedRequests, [], 'Healthy SSE transient progress must not issue Chat or Inspector requests')
    } finally {
      page.off('request', recordRequest)
    }
    await page.evaluate(({ id, view }) => {
      const emit = (window as unknown as { emitTestSnapshot: (id: string, payload: unknown) => void }).emitTestSnapshot
      emit(id, view)
    }, { id: inspected.id, view: idleView })
    await page.getByText('Turn running', { exact: true }).waitFor({ state: 'detached' })
    const checkpoint = 'commit'
    const threadGit = (...args: string[]) => execFileSync('git', args, { cwd: inspected.path, encoding: 'utf8' }).trim()
    const priorSha = threadGit('rev-parse', 'HEAD')
    await writeFile(join(inspected.path, 'story', 'characters', 'ada.md'), record('Verified Ada'))
    threadGit('add', '.')
    threadGit('-c', 'user.name=Test', '-c', 'user.email=test@local.invalid', 'commit', '-m', checkpoint)
    const promotedSha = threadGit('rev-parse', 'HEAD')
    await inspector.getByRole('tab', { name: 'Outline' }).click()
    await page.evaluate(({ threadId, commitSha }) => {
      const emit = (window as unknown as { emitTestProgress: (threadId: string, payload: unknown) => void }).emitTestProgress
      emit(threadId, { type: 'checkpoint_committed', threadId, ownerId: 'local-admin', commitSha, changedPaths: ['characters/ada.md'] })
    }, { threadId: inspected.id, commitSha: promotedSha })
    await inspector.getByRole('button', { name: /Verified Ada.*verified/ }).waitFor()
    await inspector.getByRole('tab', { name: 'Diff' }).click()
    await revisionPicker.click()
    await page.getByRole('option', { name: 'Current commit', exact: true }).click()
    await inspector.getByText('+title: Verified Ada', { exact: true }).waitFor()
    await inspector.getByRole('button', { name: 'Load older commits' }).waitFor()
    await inspector.getByRole('button', { name: 'Load older commits' }).click()
    await revisionPicker.click()
    await page.getByRole('option', { name: new RegExp('^' + initialSha.slice(0, 8)) }).click()
    await inspector.getByText('+title: Original Ada', { exact: true }).waitFor()
    assert.notEqual(priorSha, initialSha)
    await page.reload()
    await page.getByRole('link', { name: 'Connected Story', exact: true }).waitFor()
    assert.equal(await readFile(join(local, 'story', 'characters', 'ada.md'), 'utf8'), 'dirty')
    assert.equal(git('branch', '--show-current').trim(), 'main')
    assert.deepEqual(errors, [])
  } catch (error) {
    throw new Error('Browser smoke failed: ' + String(error) + '\nServer logs:\n' + logs, { cause: error })
  } finally {
    await browser?.close()
    if (server.exitCode === null) { server.kill(); await once(server, 'exit') }
    await rm(dir, { recursive: true, force: true })
  }
})
