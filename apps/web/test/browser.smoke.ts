import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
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
  const env = { ...process.env, STUDIO_DATA_DIR: join(dir, 'data'), PORT: String(port), HOST: '127.0.0.1' }
  delete (env as NodeJS.ProcessEnv).DATABASE_URL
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
    page.setDefaultTimeout(5000)
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(base)
    await page.getByRole('button', { name: 'New Story', exact: true }).click()
    await page.getByLabel('Title', { exact: true }).fill('My managed Story')
    await page.getByRole('button', { name: 'Create', exact: true }).click()
    await page.getByRole('button', { name: 'My managed Story', exact: true }).waitFor()
    await page.getByRole('button', { name: 'Main', exact: true }).waitFor()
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
    await mkdir(join(local, 'story'), { recursive: true })
    const git = (...args: string[]) => execFileSync('git', args, { cwd: local, encoding: 'utf8' })
    git('init', '-b', 'main')
    await writeFile(join(local, 'story', 'record.md'), 'original')
    git('add', '.')
    git('-c', 'user.name=Test', '-c', 'user.email=test@local.invalid', 'commit', '-m', 'Initial')
    await writeFile(join(local, 'story', 'record.md'), 'dirty')
    await page.getByRole('button', { name: 'New Story', exact: true }).click()
    await page.getByLabel('Source', { exact: true }).selectOption('local')
    await page.getByLabel('Title', { exact: true }).fill('Connected Story')
    await page.getByLabel('Absolute repository path').fill(local)
    await page.getByLabel('Story subdirectory (optional)').fill('story')
    await page.getByRole('button', { name: 'Create', exact: true }).click()
    await page.getByRole('button', { name: 'Connected Story', exact: true }).waitFor()
    await page.getByRole('button', { name: 'Main', exact: true }).waitFor()
    await page.getByRole('tab', { name: 'Explorer' }).click()
    await page.getByText('Browse canonical Story files here.').waitFor()
    await page.getByRole('tab', { name: 'Diff' }).click()
    await page.getByText('Review proposed and committed Story changes here.').waitFor()
    await page.reload()
    await page.getByRole('button', { name: 'Connected Story', exact: true }).waitFor()
    assert.equal(await readFile(join(local, 'story', 'record.md'), 'utf8'), 'dirty')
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
