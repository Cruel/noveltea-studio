import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request } from 'node:http'
import { execFileSync, spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { ACTIVE_NOVELTEA_SKILLS, SandboxClient, StoryEngine, createStoryGraph, createDockerWorkspaceBackend, createLocalWorkspaceBackend, requiredSandboxFactory, resolveInstalledSkills, type PiRunRequest, type SandboxIdentity } from '@noveltea/engine'
import { openCurrentTestDatabase as openMigratedDatabase, openCurrentDeployment } from './current-schema-fixture'
import { withDisposablePostgres } from '../src/db/disposable-postgres'
import type { DatabaseOptions } from '../src/db/kysely-connection'
import { StudioStore } from '../src/db/studio-store'
import { StoryRepoManager } from '../src/lib/story-repo.server'
import { createControllerServer, createSandboxDocker, dockerCommand, resolveSandboxMount, SandboxController, SandboxError, type SandboxDocker, type SandboxMount } from '../src/lib/sandbox-controller.server'

const token = 'a'.repeat(64)
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const record = (type: string, name: string, fields: string, body: string) =>
  `---\nschema: '0.1'\ntype: ${type}\nid: ${type}.${name}\ntitle: ${name}\nstatus: draft\ndecisions: []\n${fields}---\n${body}\n`

async function fixture(t: TestContext, real: boolean, options?: DatabaseOptions) {
  const dir = await mkdtemp(join(tmpdir(), 'nt-sandbox-'))
  const dataDir = join(dir, 'data')
  await mkdir(dataDir)
  const namespace = 'cert-' + randomUUID()
  const volumes: string[] = []
  const volume = async (suffix: string) => {
    const name = namespace + '-' + suffix
    await dockerCommand(['volume', 'create', name])
    volumes.push(name)
    return { name, path: await dockerCommand(['volume', 'inspect', '--format', '{{.Mountpoint}}', name]) }
  }
  const cache = real ? await volume('cache') : { name: '', path: join(dir, 'cache') }
  const skills = real ? await volume('skills') : { name: '', path: join(dir, 'skills') }
  await mkdir(cache.path, { recursive: true })
  const db = real ? await openCurrentDeployment(dataDir, cache.path) : await openMigratedDatabase(options ?? { backend: 'sqlite', path: join(dataDir, 'studio.sqlite') })
  const store = new StudioStore(db.shared)
  await mkdir(skills.path, { recursive: true })
  for (const name of ACTIVE_NOVELTEA_SKILLS) {
    await mkdir(join(skills.path, name), { recursive: true })
    await writeFile(join(skills.path, name, 'SKILL.md'), '# ' + name)
    if (name === 'nt-narrative-review') {
      await mkdir(join(skills.path, name, 'references'), { recursive: true })
      for (const procedure of ['continuity.md', 'player-experience.md', 'narrative-craft.md']) {
        await writeFile(join(skills.path, name, 'references', procedure), '# ' + procedure + ' procedure')
      }
    }
  }
  await store.ensureUser({ id: 'owner', name: 'Owner', email: 'owner@example.test', role: 'admin' })
  await store.ensureUser({ id: 'other', name: 'Other', email: 'other@example.test', role: 'author' })
  const repos = new StoryRepoManager(store, join(dir, 'data'), 'local', undefined, { workspaceDir: cache.path, sandbox: true })
  const story = await repos.createStory('owner', { sourceKind: 'managed', title: 'Harbor' })
  const sibling = await repos.createStory('other', { sourceKind: 'managed', title: 'Private sibling' })
  const [siblingThread] = await store.listThreads('other', sibling.id)
  assert.ok(siblingThread)
  await writeFile(join(siblingThread.worktreePath, sibling.storySubdir, 'sibling-secret.md'), 'other tenant')
  const [thread] = await store.listThreads('owner', story.id)
  assert.ok(thread)
  const storyRoot = join(thread.worktreePath, story.storySubdir)
  await mkdir(join(storyRoot, 'characters'))
  await mkdir(join(storyRoot, 'creative-direction'))
  await writeFile(join(storyRoot, 'characters/mara.md'), record('character', 'mara', 'motivation: Bring the boats home.\n', 'Mara watches the harbr.'))
  await writeFile(join(storyRoot, 'creative-direction/harbor.md'), record('creative-direction', 'harbor',
    'premise: A watchkeeper races the tide.\ncentral_conflict: The fleet cannot see the fog bank.\ngenre: Adventure\ntone: Quiet tension\nplayer_experience: Warn the fleet.\nscope: One evening on the quay.\n', 'Mara keeps watch.'))
  await writeFile(join(thread.worktreePath, 'PRIVATE.md'), 'outside Story')
  git(thread.worktreePath, 'add', '.')
  git(thread.worktreePath, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'Fixture')
  const key = { ownerId: 'owner', threadId: thread.id }
  const ro: SandboxIdentity = { ...key, mode: 'ro' }
  const rw: SandboxIdentity = { ...key, mode: 'rw' }
  const inventory = await resolveInstalledSkills({ skillsDir: skills.path })
  let clock = 0
  const containers = new Map<string, { mount: SandboxMount; mode: string }>()
  const calls: string[] = []
  let running = 0
  let parallel = 0
  const double: SandboxDocker = {
    async create(name, mount, mode) { calls.push('create:' + mode); containers.set(name, { mount, mode }) },
    async execute(name, tool, params) {
      const value = containers.get(name)!
      assert.ok(value)
      running++
      parallel = Math.max(parallel, running)
      calls.push('tool:' + tool)
      try {
        await delay(15)
        const backend = await createLocalWorkspaceBackend({ storyRoot: value.mount.storyRoot, installedSkills: inventory })
        const args = params as { path?: string }
        if (args.path?.startsWith('/opt/noveltea-skills/')) args.path = join(skills.path, args.path.slice('/opt/noveltea-skills/'.length))
        return await backend[tool](params as never)
      } catch (error) { throw new SandboxError(422, error instanceof Error ? error.message : "File tool failed.") } finally { running-- }
    },
    async remove(name) { calls.push('remove:' + containers.get(name)?.mode); containers.delete(name) },
    async list() { return [...containers.keys()] },
  }
  const driver = real ? await createSandboxDocker({ cacheVolume: cache.name, skillsVolume: skills.name,
    image: process.env.NT_SANDBOX_TEST_IMAGE ?? 'noveltea-studio-sandbox:local', namespace }) : double
  const docker: SandboxDocker = real ? {
    async create(name, mount, mode) { await driver.create(name, mount, mode); containers.set(name, { mount, mode }); calls.push('create:' + mode) },
    async execute(name, tool, params) {
      running++; parallel = Math.max(parallel, running); calls.push('tool:' + tool)
      try { return await driver.execute(name, tool, params) } finally { running-- }
    },
    async remove(name) { await driver.remove(name); calls.push('remove:' + containers.get(name)?.mode); containers.delete(name) },
    list: () => driver.list(),
  } : driver
  const controller = new SandboxController(identity => resolveSandboxMount(db.shared.read, cache.path, identity), docker, 100, () => clock, namespace)
  const socket = join(dir, 'controller.sock')
  const tokenFile = join(dir, 'token')
  await writeFile(tokenFile, token, { mode: 0o600 })
  const server = createControllerServer(controller, token)
  await new Promise<void>(yes => server.listen(socket, yes))
  t.after(async () => {
    await new Promise<void>(yes => server.close(() => yes()))
    await controller.reapOrphans()
    await db.shared.close()
    for (const name of volumes) await dockerCommand(['volume', 'rm', name])
    await rm(dir, { recursive: true, force: true })
  })
  const client = new SandboxClient(socket, tokenFile)
  const raw = (payload: object, auth = 'Bearer ' + token) => new Promise<number>((yes, no) => {
    const data = JSON.stringify(payload)
    const req = request({ socketPath: socket, method: 'POST', path: '/acquire',
      headers: { Authorization: auth, 'Content-Length': Buffer.byteLength(data) } }, res => {
      res.resume(); res.on('end', () => yes(res.statusCode!))
    })
    req.on('error', no); req.end(data)
  })
  const backend = (step: 'planner' | 'author' | 'reviewer') => createDockerWorkspaceBackend({ ...key, storyRoot, step, installedSkills: inventory }, client)
  return { dir, dataDir, cache, namespace, db, store, story, thread, storyRoot, skills, key, ro, rw, client, raw, controller, backend, containers, calls,
    advance: () => { clock += 101 }, parallel: () => parallel, docker, inventory }
}

test('Required Docker sandbox cannot be overridden by a local backend factory', () => {
  const before = { required: process.env.NT_REQUIRE_SANDBOX_TOOLS, socket: process.env.NT_SANDBOX_SOCKET, token: process.env.NT_SANDBOX_TOKEN_FILE }
  try {
    process.env.NT_REQUIRE_SANDBOX_TOOLS = '1'
    delete process.env.NT_SANDBOX_SOCKET
    delete process.env.NT_SANDBOX_TOKEN_FILE
    assert.throws(() => createStoryGraph({
      runtime: { async run() { return { tokens: 0, costUsd: 0 } } },
      workspaceBackendFactory: createLocalWorkspaceBackend,
    }), /Private sandbox socket/)
  } finally {
    for (const [key, value] of Object.entries({ NT_REQUIRE_SANDBOX_TOOLS: before.required, NT_SANDBOX_SOCKET: before.socket, NT_SANDBOX_TOKEN_FILE: before.token })) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('Writer disposal stops a running exec and waits for its RPC to settle before acknowledging quiescence', async () => {
  let started!: () => void
  const executing = new Promise<void>(yes => { started = yes })
  let removed!: () => void
  const stopped = new Promise<void>(yes => { removed = yes })
  let complete!: () => void
  const finish = new Promise<void>(yes => { complete = yes })
  const identity: SandboxIdentity = { ownerId: 'owner', threadId: 'thread', mode: 'rw' }
  const controller = new SandboxController(async () => ({ storyRoot: '/cache/story', subpath: 'story', filesystemIdentity: '1:1' }), {
    async create() {},
    async execute() {
      started()
      await finish
      throw new Error('Exec terminated')
    },
    async remove() { removed() },
    async list() { return [] },
  })
  const lease = await controller.acquire(identity)
  const result = assert.rejects(controller.execute(identity, lease, 'write', { path: 'x', content: 'test' }), /Exec terminated/)
  await executing
  let disposed = false
  const disposal = controller.dispose(identity, lease).then(() => { disposed = true })
  await stopped
  assert.equal(disposed, false)
  complete()
  await result
  await disposal
  assert.equal(disposed, true)
  await assert.rejects(controller.execute(identity, lease, 'write', { path: 'x', content: 'late write' }), /not active/)
})

test('Read-only leases bound concurrent execs and do not poison shared readers on transient failures', async () => {
  const ro: SandboxIdentity = { ownerId: 'owner', threadId: 'thread', mode: 'ro' }
  const rw: SandboxIdentity = { ownerId: 'owner', threadId: 'thread', mode: 'rw' }
  let inFlight = 0
  let maxInFlight = 0
  let failOnce = true
  let calls = 0
  const controller = new SandboxController(
    async () => ({ storyRoot: '/cache/story', subpath: 'story', filesystemIdentity: '1:1' }),
    {
      async create() {},
      async execute(_name, tool) {
        calls++
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        try {
          await delay(15)
          if (tool === 'read' && failOnce) {
            failOnce = false
            throw new Error('Transient docker exec error')
          }
          if (tool === 'write') throw new Error('Writer docker exec error')
          return { ok: true }
        } finally {
          inFlight--
        }
      },
      async remove() {},
      async list() { return [] },
    },
    5 * 60_000,
    Date.now,
    'studio',
    3,
  )
  const roLease = await controller.acquire(ro)
  const settled = await Promise.allSettled(
    Array.from({ length: 10 }, (_, i) => controller.execute(ro, roLease, 'read', { path: `file-${i}.md` })),
  )
  assert.equal(calls, 10)
  assert.equal(settled.filter(item => item.status === 'rejected').length, 1)
  assert.equal(settled.filter(item => item.status === 'fulfilled').length, 9)
  assert.ok(maxInFlight >= 2 && maxInFlight <= 3, `Expected 2..3 concurrent reads, got ${maxInFlight}`)
  // Shared read-only lease remains usable after the transient exec error.
  assert.deepEqual(await controller.execute(ro, roLease, 'read', { path: 'after.md' }), { ok: true })
  // Writer leases still poison on non-SandboxError transport failures.
  const rwLease = await controller.acquire(rw)
  await assert.rejects(controller.execute(rw, rwLease, 'write', { path: 'x.md', content: 'hi' }), /Writer docker exec error/)
  await assert.rejects(controller.execute(rw, rwLease, 'write', { path: 'x.md', content: 'hi' }), /not active/)
})

test('Delegated Foundation approval promotes status to approved through a Docker writer sandbox', async t => {
  const f = await fixture(t, false)
  await rm(join(f.storyRoot, 'creative-direction/harbor.md'))
  await rm(join(f.storyRoot, 'characters/mara.md'))
  git(f.thread.worktreePath, 'add', '-A')
  git(f.thread.worktreePath, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'Empty story')
  const draftFoundation = record('creative-direction', 'harbor',
    'premise: A watchkeeper races the tide.\ncentral_conflict: The fleet cannot see the fog bank.\ngenre: Adventure\ntone: Quiet tension\nplayer_experience: Warn the fleet.\nscope: One evening on the quay.\n',
    'Mara keeps watch.').replace('decisions: []', 'decisions:\n  - id: tone\n    statement: Quiet tension.\n    origin: agent\n    authority: delegated')
  const factory = requiredSandboxFactory({
    NT_REQUIRE_SANDBOX_TOOLS: '1',
    NT_SANDBOX_SOCKET: join(f.dir, 'controller.sock'),
    NT_SANDBOX_TOKEN_FILE: join(f.dir, 'token'),
  })
  assert.ok(factory)
  const tool = async (request: PiRunRequest, name: string, args: object = {}) => {
    const selected = request.tools.find(candidate => candidate.name === name)!
    return selected.execute('test', args, undefined, undefined, {} as Parameters<typeof selected.execute>[4])
  }
  let plannerStep = 0
  const engine = new StoryEngine({
    checkpointPath: join(f.dir, 'checkpoints-delegated.sqlite'),
    skillsDir: f.skills.path,
    workspaceBackendFactory: factory,
    runtime: {
      async run(request) {
        if (request.role === 'planner') {
          if (plannerStep++ === 0) {
            await tool(request, 'dispatch_units', { units: [{ objective: 'Draft Foundation', skills: ['nt-story-discovery'] }] })
          } else {
            await tool(request, 'complete_turn', { response: "Done." })
          }
        } else if (request.role === 'author') {
          await tool(request, 'write', { path: 'creative-direction/harbor.md', content: draftFoundation })
        } else {
          await tool(request, 'submit_review', { verdict: 'pass', summary: 'Looks good.', blockers: [], dispositions: [], suggestions: [] })
        }
        return { tokens: 5, costUsd: 0.01 }
      },
    },
  })
  try {
    const state = await engine.startTurn({
      ...f.key,
      storyRoot: f.storyRoot,
      objective: 'Create a harbor thriller',
      mode: 'autonomous',
      requireFoundationApproval: false,
    })
    assert.equal(state.pendingAuthorPrompt, null)
    const committed = git(f.thread.worktreePath, 'show', state.commitSha + ':story/creative-direction/harbor.md')
    assert.match(committed, /^status: approved$/m)
    assert.match(committed, /origin: agent\s+authority: delegated/)
    assert.equal([...f.containers.values()].some(container => container.mode === 'rw'), false)
  } finally {
    await engine.close()
  }
})

test('Controller authorizes only owner-scoped, canonical catalog projections', async t => {
  const f = await fixture(t, false)
  assert.equal(await f.raw(f.ro, ''), 401)
  assert.equal(await f.raw(f.ro, 'Bearer invalid'), 401)
  assert.equal(await f.raw({ ...f.ro, ownerId: 'other' }), 404)
  assert.equal(await f.raw({ ...f.ro, threadId: 'missing' }), 404)
  assert.equal(await f.raw({ ...f.ro, storyRoot: '/etc' }), 400)
  assert.equal(await f.raw({ ...f.ro, volumeSubpath: 'remotes/other' }), 400)
  const update = (storySubdir: string) => f.db.shared.withWriteTransaction([{ ownerId: f.key.ownerId, kind: 'story', id: f.story.id }],
    tx => tx.updateTable('stories').set({ storySubdir }).where('id', '=', f.story.id).execute())
  for (const subdir of ['', '../story', '.git', 'story/../.git']) {
    await update(subdir)
    assert.equal(await f.raw(f.ro), 409)
  }
  await update('story')
  const changeWorktree = (worktreePath: string) => f.db.shared.withWriteTransaction([{ ...f.key, kind: 'thread', id: f.thread.id }],
    tx => tx.updateTable('threads').set({ worktreePath }).where('id', '=', f.thread.id).execute())
  await changeWorktree(f.dir)
  assert.equal(await f.raw(f.ro), 409)
  await changeWorktree(f.thread.worktreePath)
  await mkdir(join(f.storyRoot, '.git'))
  assert.equal(await f.raw(f.ro), 409)
  await rm(join(f.storyRoot, '.git'), { recursive: true })
  await symlink(f.thread.worktreePath, join(f.storyRoot, 'redirect'))
  assert.equal(await f.raw(f.ro), 409)
  await rm(join(f.storyRoot, 'redirect'))
  assert.equal(await f.raw(f.ro), 200)
  assert.equal([...f.containers.values()][0]?.mount.storyRoot, f.storyRoot)
  assert.equal([...f.containers.values()][0]?.mount.subpath, `managed/owner/${f.story.repositoryId}/worktrees/${f.thread.id}/story`)
})


test('Trusted lifecycle release drains both lease modes and prevents stale writes after archival', async t => {
  const f = await fixture(t, false)
  const reader = await f.client.acquire(f.ro)
  const writer = await f.client.acquire(f.rw)
  await f.client.releaseThread({ ...f.key, ownerId: 'other' })
  assert.equal(f.containers.size, 2)
  await f.client.releaseThread(f.key)
  assert.equal(f.containers.size, 0)
  await f.store.setCatalogArchive(f.key.ownerId, 'repository', f.story.repositoryId, true)
  await assert.rejects(f.client.execute(f.ro, reader, 'read', { path: 'characters/mara.md' }), /HTTP 409/)
  await assert.rejects(f.client.execute(f.rw, writer, 'write', { path: 'late.md', content: 'stale' }), /HTTP 409/)
  await assert.rejects(f.client.acquire(f.rw), /HTTP 404/)
  await f.client.releaseThread(f.key) // retry is idempotent
})

test('Writer renewal preserves a live author step and orphan TTL removes an abandoned writer', async t => {
  const f = await fixture(t, false)
  const lease = await f.client.acquire(f.rw)
  f.advance()
  await f.client.renew(f.rw, lease)
  await f.controller.reap()
  assert.equal((await f.docker.list()).length, 1)
  await assert.rejects(f.client.acquire(f.rw), /HTTP 409/)
  f.advance()
  await f.controller.reap()
  assert.deepEqual(await f.docker.list(), [])
  await assert.rejects(f.client.renew(f.rw, lease), /HTTP 409/)
  const replacement = await f.client.acquire(f.rw)
  assert.notEqual(lease, replacement)
  await assert.rejects(f.client.execute(f.rw, lease, 'write', { path: 'late.md', content: 'stale' }), /HTTP 409/)
  await f.client.dispose(f.rw, replacement)
})

const pgUrl = process.env.NT_TEST_PG_URL ?? process.env.DATABASE_URL
test('Postgres catalog authorizes a remote Story mount only for its owner', { skip: !pgUrl }, async t => {
  await withDisposablePostgres(pgUrl!, async options => {
    await t.test('owner-scoped remotes namespace', async sub => {
      const f = await fixture(sub, false, options)
      const worktreePath = join(f.cache.path, 'remotes', 'other', 'remote-story', 'worktrees', 'remote-thread')
      const storyRoot = join(worktreePath, 'nested', 'story')
      await mkdir(storyRoot, { recursive: true })
      await f.store.createStory('other', { id: 'remote-story', title: 'Remote', sourceKind: 'github',
        repoPath: join(f.cache.path, 'remotes', 'other', 'remote-story', 'repo'), storySubdir: 'nested/story',
        remoteRepoId: '123', remoteFullName: 'owner/repo', defaultBranch: 'main' }, {
        id: 'remote-thread', storyId: 'remote-story', title: 'Remote Thread', branchName: 'studio/remote-thread',
        worktreePath, baseSha: 'a'.repeat(40),
      })
      const identity: SandboxIdentity = { ownerId: 'other', threadId: 'remote-thread', mode: 'ro' }
      assert.equal(await f.raw({ ...identity, ownerId: 'owner' }), 404)
      assert.equal(await f.raw(identity), 200)
      assert.equal([...f.containers.values()][0]?.mount.subpath, 'remotes/other/remote-story/worktrees/remote-thread/nested/story')
    })
  })
})

test('Standalone controller reaps real orphan containers at startup and serves its private Unix socket', {
  skip: process.env.NT_DOCKER_TEST !== '1', timeout: 60_000,
}, async t => {
  const f = await fixture(t, true)
  await f.client.acquire(f.rw)
  const [orphan] = await f.docker.list()
  assert.ok(orphan)
  const socket = join(f.dir, 'standalone.sock')
  const tokenFile = join(f.dir, 'token')
  const env = { ...process.env,
    STUDIO_DATA_DIR: f.dataDir, STUDIO_GIT_CACHE_DIR: f.cache.path,
    NT_SANDBOX_SOCKET: socket, NT_SANDBOX_TOKEN_FILE: tokenFile,
    NT_SANDBOX_CACHE_VOLUME: f.cache.name, NT_SANDBOX_SKILLS_VOLUME: f.skills.name,
    NT_SANDBOX_NAMESPACE: f.namespace, NT_SANDBOX_IMAGE: process.env.NT_SANDBOX_TEST_IMAGE ?? 'noveltea-studio-sandbox:local',
  }
  delete (env as NodeJS.ProcessEnv).DATABASE_URL
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/lib/sandbox-controller-cli.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let logs = ''
  child.stderr.on('data', chunk => { logs += chunk })
  child.stdout.resume()
  const exited = new Promise<number | null>((yes, no) => { child.once('error', no); child.once('exit', yes) })
  const health = () => new Promise<number>((yes, no) => {
    const req = request({ socketPath: socket, method: 'GET', path: '/health', headers: { Authorization: 'Bearer ' + token } }, res => {
      res.resume(); res.on('end', () => yes(res.statusCode!))
    })
    req.on('error', no); req.end()
  })
  try {
    let ready = false
    for (let i = 0; i < 150 && child.exitCode === null; i++) {
      if (await health().catch(() => 0) === 200) { ready = true; break }
      await delay(50)
    }
    assert.ok(ready, logs)
    assert.ok(!(await f.docker.list()).includes(orphan))
    const client = new SandboxClient(socket, tokenFile)
    const lease = await client.acquire(f.ro)
    const result = await client.execute(f.ro, lease, 'read', { path: 'characters/mara.md' }) as { content: string }
    assert.match(result.content, /harbr/)
    await client.acquire(f.rw)
    child.kill('SIGTERM')
    assert.equal(await exited, 0, logs)
    assert.deepEqual(await f.docker.list(), [])
    await assert.rejects(health())
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exited.catch(() => {})
  }
})

for (const real of [false, true]) {
  test(`Mode-split sandbox tools and a complete StoryEngine Turn (${real ? 'rootless Docker' : 'controller double'})`,
    { skip: real && process.env.NT_DOCKER_TEST !== '1', timeout: 120_000 }, async t => {
    const f = await fixture(t, real)
    if (real) {
      const name = 'nt-sandbox-mismatch-' + randomUUID()
      const actual = await resolveSandboxMount(f.db.shared.read, f.thread.worktreePath.split('/managed/')[0]!, f.ro)
      await assert.rejects(f.docker.create(name, { ...actual, filesystemIdentity: '0:0' }, 'ro'), /different Story directory/)
      await f.docker.remove(name)
      f.calls.length = 0
    }
    const reviewers = await Promise.all([f.backend('reviewer'), f.backend('reviewer'), f.backend('reviewer')])
    const reads = await Promise.all(reviewers.map(backend => backend.read({ path: 'characters/mara.md' })))
    assert.ok(reads.every(value => value.content.includes('harbr')))
    assert.equal(f.calls.filter(call => call === 'create:ro').length, 1)
    assert.ok(f.parallel() >= 2)
    assert.equal(f.calls.filter(call => call.startsWith('remove:')).length, 0)
    await assert.rejects(reviewers[0]!.write({ path: 'x', content: 'no' }), /Read-only/)
    const lease = await f.client.acquire(f.ro)
    await assert.rejects(f.client.execute(f.ro, lease, 'write', { path: 'x', content: 'no' }), /HTTP 403/)
    const writer = await f.backend('author')
    assert.equal(writer.hasAttachedSources, false)
    await assert.rejects(f.backend('author'), /HTTP 409/)
    await writer.write({ path: 'scratch/a.md', content: 'hello hello' })
    await writer.edit({ path: 'scratch/a.md', oldText: 'hello', newText: 'world', replaceAll: true })
    await writer.move({ from: 'scratch/a.md', to: 'scratch/b.md' })
    assert.deepEqual((await writer.find({ path: 'scratch' })).entries, ['scratch/b.md'])
    assert.equal((await writer.grep({ pattern: 'world', path: 'scratch' })).matches.length, 1)
    assert.equal((await writer.ls({ path: 'scratch' })).entries[0]?.name, 'b.md')
    const skill = f.inventory.get('nt-catalog').skillFile
    assert.match((await writer.read({ path: skill })).content, /nt-catalog/)
    const logicalSkill = 'skill://nt-catalog/SKILL.md'
    assert.equal((await writer.read({ path: logicalSkill })).content, (await writer.read({ path: skill })).content)
    await assert.rejects(writer.read({ path: 'skill://unknown/SKILL.md' }))
    await assert.rejects(writer.read({ path: 'skill://nt-catalog/../nt-event-design/SKILL.md' }))
    await assert.rejects(writer.write({ path: logicalSkill, content: 'no' }))
    await assert.rejects(writer.edit({ path: logicalSkill, oldText: 'nt-catalog', newText: 'no' }))
    await assert.rejects(writer.delete({ path: logicalSkill }))
    await assert.rejects(writer.move({ from: logicalSkill, to: 'scratch/skill.md' }))
    for (const path of ['../PRIVATE.md', '/etc/passwd', '.git', '/story/../PRIVATE.md', '../../../../../../other/sibling-secret.md', '/story/sibling-secret.md']) await assert.rejects(writer.read({ path }))
    await assert.rejects(writer.read({ path: 'PRIVATE.md', scope: 'attachedSources' }))
    if (real) {
      const name = [...f.containers].find(([, value]) => value.mode === 'rw')![0]
      const inspect = JSON.parse(await dockerCommand(['inspect', name]))[0]
      assert.equal(inspect.HostConfig.NetworkMode, 'none')
      assert.deepEqual(inspect.HostConfig.CapDrop, ['ALL'])
      assert.ok(inspect.HostConfig.SecurityOpt.includes('no-new-privileges'))
      assert.equal(inspect.HostConfig.ReadonlyRootfs, true)
      assert.deepEqual(inspect.Mounts.map((m: { Destination: string }) => m.Destination).sort(), ['/opt/noveltea-skills', '/story'])
      assert.equal(await dockerCommand(['exec', name, 'node', '-e', 'const f=require("fs"); console.log([f.existsSync("/story/.git"),f.existsSync("/PRIVATE.md"),f.existsSync("/story/PRIVATE.md"),f.existsSync("/story/sibling-secret.md"),f.existsSync("/managed"),f.existsSync("/remotes")].join(","))']), 'false,false,false,false,false,false')
      await dockerCommand(['exec', name, 'node', '-e', 'const s=require("net").connect({host:"1.1.1.1",port:443}); s.on("connect",()=>process.exit(1)); s.on("error",()=>process.exit(0)); setTimeout(()=>process.exit(0),1000)'])
      const readOnly = [...f.containers].find(([, value]) => value.mode === 'ro')![0]
      await assert.rejects(dockerCommand(['exec', readOnly, 'touch', '/story/no']))
    }
    await writer.delete({ path: 'scratch', recursive: true })
    await writer.dispose?.()
    assert.equal(f.calls.filter(call => call === 'remove:rw').length, 1)
    await assert.rejects(writer.write({ path: 'after', content: 'no' }))
    f.advance()
    await f.controller.reap()
    assert.deepEqual(await f.docker.list(), [])
    let plans = 0
    let snapshot = false
    let lenses = 0
    const tool = async (request: PiRunRequest, name: string, args: object = {}) => {
      const selected = request.tools.find(tool => tool.name === name)!
      return selected.execute('test', args, undefined, undefined, {} as Parameters<typeof selected.execute>[4])
    }
    assert.equal(requiredSandboxFactory({}), undefined)
    assert.throws(() => requiredSandboxFactory({ NT_REQUIRE_SANDBOX_TOOLS: '1' }), /Private sandbox socket/)
    const factory = requiredSandboxFactory({ NT_REQUIRE_SANDBOX_TOOLS: '1', NT_SANDBOX_SOCKET: join(f.dir, 'controller.sock'), NT_SANDBOX_TOKEN_FILE: join(f.dir, 'token') })
    assert.ok(factory)
    const engine = new StoryEngine({
      checkpointPath: join(f.dir, 'checkpoints.sqlite'), skillsDir: f.skills.path,
      workspaceBackendFactory: factory,
      onEvent(event) {
        if (event.type === 'draft_snapshotted') snapshot = ![...f.containers.values()].some(container => container.mode === 'rw')
      },
      runtime: { async run(request) {
        if (request.role === 'planner') {
          await tool(request, 'read', { path: 'characters/mara.md' })
          if (plans++ === 0) await tool(request, 'dispatch_units', { units: [{ objective: 'Fix typo', skills: ['nt-narrative-composition'], review: 'final' }] })
          else await tool(request, 'complete_turn', { response: "Done." })
        } else if (request.role === 'author') {
          await tool(request, 'edit', { path: 'characters/mara.md', oldText: 'harbr', newText: 'harbor' })
          assert.match(JSON.stringify(await tool(request, 'git_status')), /mara.md/)
        } else {
          lenses++
          assert.match(JSON.stringify(await tool(request, 'read', { path: 'characters/mara.md' })), /harbor/)
          assert.match(JSON.stringify(await tool(request, 'git_diff')), /harbor/)
          await tool(request, 'noveltea_narrative', { subcommand: 'context', args: ['--kind', 'review'] })
          await tool(request, 'submit_review', { verdict: 'pass', summary: 'Good.', blockers: [], dispositions: [], suggestions: [] })
        }
        return { tokens: 7, costUsd: 0.01 }
      } },
    })
    try {
      const state = await engine.startTurn({ ...f.key, storyRoot: f.storyRoot, objective: 'Fix typo' })
      assert.equal((await engine.inspectThread(f.key))?.status, 'completed')
      assert.match(git(f.thread.worktreePath, 'show', state.commitSha + ':story/characters/mara.md'), /Mara watches the harbor/)
      assert.ok(snapshot)
      assert.equal(lenses, 3)
      assert.equal(f.calls.filter(call => call === 'remove:rw').length, 2)
      assert.match(await readFile(join(f.thread.worktreePath, 'PRIVATE.md'), 'utf8'), /outside Story/)
    } finally { await engine.close() }
  })
}
