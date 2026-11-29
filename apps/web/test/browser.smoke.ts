import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, type Request as BrowserRequest } from 'playwright'
import Database from 'better-sqlite3'

async function freePort() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  await new Promise<void>(resolve => server.close(() => resolve()))
  return address.port
}

test('production Web shell creates, switches, renames, archives and deletes Threads; connects a local Story', { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-browser-'))
  const port = await freePort()
  const base = 'http://127.0.0.1:' + port
  const env = { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: join(dir, 'pi'),
    PI_OFFLINE: '1', STUDIO_DATA_DIR: join(dir, 'data'), PORT: String(port), HOST: '127.0.0.1' }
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
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(base)
    await page.getByRole('button', { name: 'New Story', exact: true }).click()
    await page.getByLabel('Title', { exact: true }).fill('My managed Story')
    await page.getByRole('button', { name: 'Create', exact: true }).click()
    await page.getByRole('button', { name: 'My managed Story', exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: 'My managed Story', exact: true }).getAttribute('aria-description'), 'Studio-managed repository')
    await page.getByRole('button', { name: 'Main', exact: true }).waitFor()
    // Actual production GET + SSE endpoints must be reachable.
    await page.getByText('Live', { exact: true }).waitFor()
    // The real workspace must preserve the composer through mobile navigation.
    const composer = page.getByRole('textbox', { name: 'Author prompt' })
    await composer.fill('Unsent mobile draft')
    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByRole('tab', { name: 'Inspector', exact: true }).click()
    await composer.waitFor({ state: 'hidden' })
    await page.getByRole('tab', { name: 'Chat', exact: true }).click()
    assert.equal(await composer.inputValue(), 'Unsent mobile draft')
    await page.getByRole('button', { name: 'Open Stories and Threads' }).click()
    await page.getByRole('dialog', { name: 'Stories and Threads' }).getByRole('button', { name: 'Main', exact: true }).click()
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
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await page.getByRole('radio', { name: 'light' }).click()
    assert.equal(await page.locator('html').evaluate(el => el.classList.contains('dark')), false)
    await page.getByRole('dialog', { name: 'Settings', exact: true }).getByRole('button', { name: 'Close', exact: true }).click()
    assert.equal(await composer.inputValue(), 'Unsent mobile draft')
    await page.reload()
    assert.equal(await page.locator('html').evaluate(el => el.classList.contains('dark')), false)
    await page.getByText('Live', { exact: true }).waitFor()
    assert.ok(await page.evaluate(() => document.documentElement.scrollHeight <= document.documentElement.clientHeight))
    const db = new Database(join(dir, 'data', 'studio.sqlite'), { readonly: true })
    const threadId = (db.prepare('select id from threads').get() as { id: string }).id
    db.close()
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
    await page.getByLabel('Creative mode').selectOption('autonomous')
    await page.getByLabel('Author prompt').fill('Autonomous prompt')
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await page.getByText('Autonomous prompt', { exact: true }).waitFor()
    assert.deepEqual(posted, [
      { objective: 'Collaborative prompt', mode: 'collaborative' },
      { objective: 'Autonomous prompt', mode: 'autonomous' },
    ])
    const beforeReconnect = streamConnections
    snapshot = { ...snapshot, busy: true, inspection: {
      status: 'active', activeNodes: ['author_unit'], activeUnits: [{ objective: 'Live work' }],
      reviewRound: 2, usage: { calls: 4, tokens: 52, costUsd: 0.04 },
    } }
    await page.getByText('Turn running', { exact: true }).waitFor()
    await page.getByText('Work unit: Live work', { exact: true }).waitFor()
    await page.getByText('Review round 2', { exact: true }).waitFor()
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
    snapshot = { ...snapshot, busy: false, inspection: {
      status: 'paused', checkpointId: 'foundation-checkpoint', commitSha: baseSha, draftSha,
      activeNodes: [], activeUnits: [], usage: { calls: 4, tokens: 52, costUsd: 0.04, elapsedMs: 100 },
      pendingAuthorPrompt: { kind: 'foundation_approval', summary: 'Approve Creative Direction',
        draftSha, foundationId: 'creative-direction.harbor', foundationTitle: 'Harbor',
        foundationPath: 'creative-direction/harbor.md', direction: [{ label: 'Premise', value: 'A harbor mystery' }],
        decisions: [{ id: 'pace', statement: 'Balanced pacing', origin: 'agent', authority: 'delegated' }],
      },
    } }
    await page.route(endpoint + '/turn?stagedDiff=*', async route => {
      assert.equal(new URL(route.request().url()).searchParams.get('stagedDiff'), 'foundation-checkpoint')
      await route.fulfill({ json: { base: baseSha, revision: draftSha, files: [{ path: 'creative-direction/harbor.md', patch: '+Balanced pacing' }] } })
    })
    await page.reload()
    await page.getByRole('heading', { name: 'Foundation approval' }).waitFor()
    await page.getByText('A harbor mystery', { exact: false }).waitFor()
    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByRole('tab', { name: 'Chat', exact: true }).waitFor()
    const approval = page.getByRole('checkbox', { name: /Balanced pacing/ })
    await approval.check()
    await page.getByRole('button', { name: /Inspect staged diff/ }).click()
    await page.getByRole('tab', { name: 'Inspector', exact: true, selected: true }).waitFor()
    await page.getByRole('tab', { name: 'Diff', selected: true }).waitFor()
    await page.getByText('+Balanced pacing', { exact: true }).waitFor()
    await page.getByRole('tab', { name: 'Chat', exact: true }).click()
    assert.equal(await approval.isChecked(), true)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.getByRole('button', { name: 'Approve selected decisions' }).click()
    await page.getByRole('heading', { name: 'Foundation approval' }).waitFor({ state: 'detached' })
    assert.deepEqual(resumed, [{ checkpointId: 'foundation-checkpoint',
      response: { kind: 'foundation_approval', decision: 'approve', acceptedDecisionIds: ['pace'] } }])
    await page.unroute(endpoint + '/turn?stagedDiff=*')
    await page.unroute(endpoint + '/turn')
    await page.unroute(endpoint + '/events')
    await page.reload()
    await page.getByText('Live', { exact: true }).waitFor()
    // Test actual React controls through their accessible UI and persisted server functions.
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await page.getByText('No available Pi models.', { exact: false }).waitFor()
    assert.equal(await page.getByRole('button', { name: 'Add Role profile' }).isDisabled(), true)
    await page.getByLabel('Model calls', { exact: true }).fill('7')
    await page.getByRole('button', { name: 'Save settings' }).click()
    await page.getByRole('button', { name: 'New Thread', exact: true }).waitFor()
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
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
    await reviewer.getByLabel('reviewer', { exact: true }).check()
    await reviewer.getByLabel('Specialized scope').fill('reviewer:continuity')
    await reviewer.getByRole('button', { name: 'Assign scope' }).click()
    const model = reviewer.getByLabel('Model', { exact: true })
    await model.waitFor()
    const options = await model.locator('option').evaluateAll(items => items.map(item => (item as HTMLOptionElement).value))
    assert.ok(options.length > 1, JSON.stringify(options))
    await model.selectOption(options[1]!)
    const level = reviewer.getByLabel('Thinking')
    const firstLevel = await level.locator('option').first().getAttribute('value')
    assert.ok(firstLevel)
    await level.selectOption(firstLevel)
    await page.getByLabel('Tokens', { exact: true }).fill('1234')
    await page.getByLabel('Cost (USD)', { exact: true }).fill('0.5')
    await page.getByRole('button', { name: 'Save settings' }).click()
    await page.getByRole('button', { name: 'New Thread', exact: true }).waitFor()
    await page.reload()
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await page.getByRole('group', { name: 'Reviewer', exact: true }).getByRole('button', { name: 'Remove scope reviewer:continuity' }).waitFor()
    assert.equal(await page.getByLabel('Tokens', { exact: true }).inputValue(), '1234')
    assert.equal(await page.getByRole('group', { name: 'Reviewer', exact: true }).getByLabel('Model').inputValue(), options[1])
    // Merge Reviewer back into Planner and delete its profile.
    await page.getByRole('group', { name: 'Planner', exact: true }).getByLabel('reviewer', { exact: true }).check()
    await page.getByRole('group', { name: 'Reviewer', exact: true }).getByRole('button', { name: 'Delete profile' }).click()
    await page.getByRole('button', { name: 'Save settings' }).click()
    await page.getByRole('button', { name: 'Thread settings' }).click()
    await page.getByRole('dialog', { name: 'Thread settings' }).getByLabel('Creative mode', { exact: true }).selectOption('autonomous')
    await page.getByLabel('Override Role profiles').check()
    await page.getByRole('group', { name: 'Author', exact: true }).getByLabel('Profile name').fill('Thread Author')
    await page.getByLabel('Tokens', { exact: true }).fill('0')
    await page.getByRole('button', { name: 'Save Thread settings' }).click()
    await page.getByRole('button', { name: 'Thread settings' }).filter({ hasText: 'Autonomous' }).waitFor()
    await page.reload()
    await page.getByRole('button', { name: 'Thread settings' }).click()
    assert.equal(await page.getByRole('dialog', { name: 'Thread settings' }).getByLabel('Creative mode', { exact: true }).inputValue(), 'autonomous')
    assert.equal(await page.getByLabel('Tokens', { exact: true }).inputValue(), '0')
    await page.getByRole('group', { name: 'Thread Author', exact: true }).waitFor()
    await page.getByLabel('Override Role profiles').uncheck()
    await page.getByLabel('Tokens', { exact: true }).fill('')
    await page.getByRole('button', { name: 'Save Thread settings' }).click()
    await page.getByRole('button', { name: 'New Thread', exact: true }).waitFor()
    await page.getByRole('button', { name: 'New Thread', exact: true }).click()
    await page.getByLabel('Title', { exact: true }).fill('Alternate')
    await page.getByRole('button', { name: 'Create', exact: true }).click()
    await page.getByRole('button', { name: 'Alternate', exact: true }).waitFor()
    await page.getByRole('button', { name: 'Alternate', exact: true }).click()
    await page.getByRole('button', { name: 'Rename Thread' }).click()
    await page.getByLabel('Title', { exact: true }).fill('Revision')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await page.getByRole('button', { name: 'Revision', exact: true }).waitFor()
    await page.getByRole('button', { name: 'Archive Thread' }).click()
    await page.getByRole('button', { name: 'Revision', exact: true }).waitFor({ state: 'detached' })
    await page.getByRole('button', { name: 'Main', exact: true }).click()
    await page.getByRole('button', { name: 'Delete Thread', exact: true }).click()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete Thread' }).click()
    await page.getByRole('button', { name: 'Main', exact: true }).waitFor({ state: 'detached' })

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
`
    await writeFile(join(local, 'story', 'characters', 'ada.md'), record('Original Ada'))
    git('add', '.')
    git('-c', 'user.name=Test', '-c', 'user.email=test@local.invalid', 'commit', '-m', 'Initial')
    const initialSha = git('rev-parse', 'HEAD').trim()
    for (let i = 0; i < 105; i++) git('-c', 'user.name=Test', '-c', 'user.email=test@local.invalid', 'commit', '--allow-empty', '-m', 'Pre-attachment commit ' + i)
    await writeFile(join(local, 'story', 'characters', 'ada.md'), 'dirty')
    await page.getByRole('button', { name: 'New Story', exact: true }).click()
    await page.getByRole('button', { name: 'Connect local Git repository' }).click()
    await page.getByLabel('Title', { exact: true }).fill('Connected Story')
    await page.getByLabel('Absolute repository path').fill(local)
    await page.getByLabel('Story subdirectory (optional)').fill('story')
    await page.getByRole('button', { name: 'Create', exact: true }).click()
    await page.getByRole('button', { name: 'Connected Story', exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: 'Connected Story', exact: true }).getAttribute('aria-description'), 'Connected local repository')
    await page.getByRole('button', { name: 'Main', exact: true }).waitFor()
    const inspector = page.getByRole('region', { name: 'Story inspector' })
    await inspector.getByRole('button', { name: /Original Ada/ }).click()
    await inspector.getByRole('heading', { name: 'Original Ada', exact: true }).waitFor()
    await inspector.getByText('YAML frontmatter', { exact: true }).waitFor()
    await inspector.getByRole('tab', { name: 'Diff' }).click()
    const revisionPicker = inspector.getByLabel('Diff revision')
    await inspector.getByRole('button', { name: 'Load older commits' }).waitFor()
    assert.equal(await revisionPicker.locator('option[value="' + initialSha + '"]').count(), 0)
    await inspector.getByRole('button', { name: 'Load older commits' }).click()
    await revisionPicker.locator('option[value="' + initialSha + '"]').waitFor({ state: 'attached' })
    await revisionPicker.selectOption(initialSha)
    await inspector.getByText('+title: Original Ada', { exact: true }).waitFor()
    await inspector.getByLabel('Diff layout').selectOption('split')
    await inspector.getByText('+title: Original Ada', { exact: true }).waitFor()

    // Drive the real inspector query against the isolated Thread repository.
    // The transport fixture emits the same checkpoint event as StoryEngine.
    const inspectionDb = new Database(join(dir, 'data', 'studio.sqlite'), { readonly: true })
    const inspected = inspectionDb.prepare("select id, worktree_path as path from threads where story_id = (select id from stories where title = 'Connected Story')").get() as { id: string; path: string }
    inspectionDb.close()
    // Keep an actual production SSE connection open while injecting an active
    // snapshot and transient progress. Neither panel should refetch during a
    // period exceeding both of the former active-Turn polling intervals.
    await inspector.getByRole('tab', { name: 'Outline' }).click()
    await page.getByText('Live', { exact: true }).waitFor()
    const idleView = await page.evaluate(async id => (await fetch('/api/threads/' + id + '/turn')).json(), inspected.id)
    await page.evaluate(({ id, view }) => {
      const emit = (window as unknown as { emitTestSnapshot: (id: string, payload: unknown) => void }).emitTestSnapshot
      emit(id, { ...view, busy: true })
    }, { id: inspected.id, view: idleView })
    await page.getByText('Turn running', { exact: true }).waitFor()
    const unexpectedRequests: string[] = []
    const recordRequest = (request: BrowserRequest) => {
      if (['fetch', 'xhr'].includes(request.resourceType())) unexpectedRequests.push(request.url())
    }
    page.on('request', recordRequest)
    try {
      await page.evaluate(id => {
        const emit = (window as unknown as { emitTestProgress: (id: string, payload: unknown) => void }).emitTestProgress
        const key = { threadId: id, ownerId: 'local-admin' }
        const usage = { calls: 2, tokens: 73, costUsd: 0.04, elapsedMs: 100 }
        emit(id, { ...key, type: 'node_started', node: 'independent_review', lens: 'continuity' })
        emit(id, { ...key, type: 'review_completed', reviewRound: 3, feedback: [] })
        emit(id, { ...key, type: 'usage_updated', delta: usage, total: usage })
        emit(id, { ...key, type: 'usage_updated', delta: usage, total: usage })
      }, inspected.id)
      await page.getByText('independent review · continuity', { exact: true }).waitFor()
      await page.getByText('Review round 3', { exact: true }).waitFor()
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
    await inspector.getByLabel('Diff revision').selectOption('')
    await inspector.getByText('+title: Verified Ada', { exact: true }).waitFor()
    await inspector.getByRole('button', { name: 'Load older commits' }).waitFor()
    await inspector.getByRole('button', { name: 'Load older commits' }).click()
    await revisionPicker.locator('option[value="' + initialSha + '"]').waitFor({ state: 'attached' })
    await revisionPicker.selectOption(initialSha)
    await inspector.getByText('+title: Original Ada', { exact: true }).waitFor()
    assert.notEqual(priorSha, initialSha)
    await page.reload()
    await page.getByRole('button', { name: 'Connected Story', exact: true }).waitFor()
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
