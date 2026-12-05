import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import type { ThreadView } from '../src/lib/turn-service'

test('Live local Pi browser smoke: Discovery, Foundation, authoring, Diff and Thread fork', { timeout: 600_000 }, async () => {
  // Leave enough time for cleanup before the test runner's deadline. Real
  // model repair rounds vary; do not impose a separate authoring call cap.
  const deadline = Date.now() + 570_000
  const dir = await mkdtemp(join(tmpdir(), 'studio-live-web-'))
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const address = listener.address()
  assert.ok(address && typeof address !== 'string')
  const port = address.port
  await new Promise<void>(resolve => listener.close(() => resolve()))
  const base = 'http://127.0.0.1:' + port
  const env = { ...process.env, DATABASE_URL: '', PI_OFFLINE: '', STUDIO_DATA_DIR: dir, PORT: String(port), HOST: '127.0.0.1' }
  const server = spawn(process.execPath, ['.output/server/index.mjs'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let logs = ''
  server.stdout.on('data', data => { logs += data })
  server.stderr.on('data', data => { logs += data })
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  try {
    for (let i = 0; i < 150; i++) {
      if (await fetch(base).then(r => r.ok).catch(() => false)) break
      await delay(200)
    }
    browser = await chromium.launch({ headless: true })
    const page = await browser.newPage({ viewport: { width: 1500, height: 950 } })
    page.setDefaultTimeout(15_000)
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(base)
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    const models = page.getByRole('combobox', { name: 'Model', exact: true })
    await models.first().waitFor()
    const model = process.env.NT_LIVE_WEB_MODEL ?? 'openai-codex/gpt-6.2-sol'
    for (const select of await models.all()) {
      await select.click()
      await page.getByRole('option', { name: model, exact: true }).click()
    }
    await page.getByLabel('Model calls', { exact: true }).fill('')
    await page.getByRole('button', { name: 'Save settings' }).click()
    await page.getByRole('button', { name: 'New Story', exact: true }).click()
    await page.getByLabel('Title', { exact: true }).fill('The Silent Beacon')
    await page.getByRole('button', { name: 'Create', exact: true }).click()
    await page.getByRole('link', { name: 'Main', exact: true }).waitFor()
    await page.locator('.composer:not(:has([role="status"]))').waitFor()
    const threadPath = async () => {
      const response = page.waitForResponse(r => /\/api\/threads\/[^/]+\/turn$/.test(r.url()) && r.request().method() === 'GET')
      await page.reload()
      return new URL((await response).url()).pathname
    }
    let endpoint = await threadPath()
    const inspect = async () => await page.evaluate(async path => (await fetch(path)).json(), endpoint) as ThreadView
    const waitFor = async (predicate: (view: ThreadView) => boolean) => {
      while (Date.now() < deadline) {
        const view = await inspect()
        if (!view.busy && ['interrupted', 'cancelled'].includes(view.inspection?.status ?? '')) throw new Error('Turn ' + view.inspection?.status + ': ' + JSON.stringify(view.messages))
        if (!view.busy && predicate(view)) return view
        await delay(1000)
      }
      throw new Error('Timed out waiting for live Turn; last state: ' + JSON.stringify(await inspect()))
    }
    const send = async (text: string) => {
      await page.getByLabel('Author prompt').fill(text)
      await page.getByRole('button', { name: 'Send', exact: true }).click()
    }
    await send('Develop only the Foundation for a tiny interactive mystery, The Silent Beacon: one lighthouse keeper, one stormy evening, investigate why the lamp went out. Begin with a short Baseline discovery question set before drafting, then pause for explicit Foundation approval. Do not develop later records in this Turn.')
    let sawDiscovery = false, sawFoundation = false
    const card = page.getByRole('region', { name: 'Author interaction' })
    for (;;) {
      const view = await waitFor(v => Boolean(v.inspection?.pendingAuthorPrompt) || v.inspection?.status === 'completed')
      const prompt = view.inspection?.pendingAuthorPrompt
      if (!prompt) break
      if (prompt.kind === 'question_set') {
        sawDiscovery = true
        console.log('Live smoke: Baseline discovery')
        await card.getByRole('heading', { name: 'Question set' }).waitFor()
        for (const question of prompt.questions) {
          const group = card.getByRole('group', { name: question.prompt, exact: true })
          if (question.options.length) {
            const option = question.options.find(o => o.id === question.recommendedOptionId) ?? question.options[0]!
            await group.getByRole('radio', { name: option.label, exact: false }).check()
          } else if (question.allowFreeText) await group.getByRole('textbox').fill('A concise, atmospheric coastal mystery set over one stormy evening; the lighthouse keeper investigates a failed lamp. No supernatural elements.')
          else if (question.allowDelegation) await group.getByRole('radio', { name: 'Decide for me' }).check()
          else throw new Error('Cannot answer discovery question: ' + question.prompt)
        }
        await card.getByRole('button', { name: 'Submit answers' }).click()
      } else if (prompt.kind === 'foundation_approval') {
        sawFoundation = true
        console.log('Live smoke: Foundation approval and staged diff')
        await card.getByRole('button', { name: /Inspect staged diff/ }).click()
        await page.getByRole('tab', { name: 'Diff', selected: true }).waitFor()
        await page.getByLabel('Diff layout').waitFor()
        await card.getByRole('button', { name: 'Approve as-is' }).click()
      } else throw new Error('Unexpected live author prompt: ' + JSON.stringify(prompt))
      const oldCheckpoint = view.inspection?.checkpointId
      await waitFor(v => v.inspection?.checkpointId !== oldCheckpoint)
    }
    const foundation = await waitFor(v => v.inspection?.status === 'completed')
    assert.ok(sawDiscovery && sawFoundation, 'Expected both discovery and explicit Foundation approval')
    const foundationSha = foundation.inspection!.commitSha
    console.log('Live smoke: Foundation committed ' + foundationSha)
    await send('Make one focused authoring change: create a single draft Character record for the lighthouse keeper named Mara. Use the installed character-development skill, validate, and independently Editorial review the change. Do not add anything else or change the Foundation.')
    const authored = await waitFor(v => v.inspection?.checkpointId !== foundation.inspection?.checkpointId && (v.inspection?.status === 'completed' || Boolean(v.inspection?.pendingAuthorPrompt)))
    assert.equal(authored.inspection?.status, 'completed', JSON.stringify(authored.inspection?.pendingAuthorPrompt))
    assert.notEqual(authored.inspection?.commitSha, foundationSha)
    console.log('Live smoke: Authoring committed ' + authored.inspection!.commitSha)
    await page.getByRole('tab', { name: 'Timeline' }).click()
    const checkpoint = page.getByRole('article', { name: 'Checkpoint ' + authored.inspection!.checkpointId })
    await checkpoint.getByRole('button', { name: 'Inspect commit diff' }).click()
    await page.getByRole('tab', { name: 'Diff', selected: true }).waitFor()
    await page.getByLabel('Diff layout').waitFor()
    await page.getByRole('tab', { name: 'Timeline' }).click()
    await checkpoint.getByRole('button', { name: 'Fork', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Fork Thread' })
    await dialog.getByLabel('Thread title').fill('Alternate Beacon')
    const forkResponse = page.waitForResponse(r => new URL(r.url()).pathname === endpoint && r.request().method() === 'POST' && r.status() === 201)
    await dialog.getByRole('button', { name: 'Create fork' }).click()
    const { threadId } = await (await forkResponse).json() as { threadId: string }
    const forkButton = page.getByRole('link', { name: 'Alternate Beacon', exact: true })
    await forkButton.waitFor()
    await forkButton.and(page.locator('[aria-current="page"]')).waitFor()
    assert.equal(await forkButton.getAttribute('aria-description'), 'Forked Thread')
    await forkButton.getByText('Fork', { exact: true }).waitFor()
    assert.equal(new URL(page.url()).pathname, await forkButton.getAttribute('href'))
    assert.ok(new URL(page.url()).pathname.endsWith('/' + threadId))
    const source = endpoint
    endpoint = '/api/threads/' + encodeURIComponent(threadId) + '/turn'
    assert.notEqual(endpoint, source)
    const fork = await inspect()
    assert.equal(fork.inspection?.commitSha, authored.inspection?.commitSha)
    assert.equal(fork.ancestry?.checkpointId, authored.inspection?.checkpointId)
    await page.getByRole('tab', { name: 'Timeline' }).click()
    await page.getByText('Fork ancestry', { exact: true }).waitFor()
    assert.deepEqual(errors, [])
    console.log('Live smoke: Fork verified ' + fork.inspection?.threadId)
  } catch (error) {
    throw new Error('Live browser smoke failed: ' + String(error) + '\nServer logs:\n' + logs, { cause: error })
  } finally {
    await browser?.close()
    if (server.exitCode === null) { server.kill(); await once(server, 'exit') }
    if (process.env.NT_KEEP_LIVE_WEB_DATA === '1') console.log('Live browser data: ' + dir)
    else await rm(dir, { recursive: true, force: true })
  }
})
