import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Pool } from 'pg'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite'
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres'
import { ACTIVE_NOVELTEA_SKILLS, StoryEngine, createPiRuntimeProvider, piSessionPathSegment } from '@noveltea/engine'
import { withDisposableState } from './migration-certification/disposable-state'
import { gitHostFixture } from './git-host-fixture'
import { GitConnectionService } from '../src/lib/git-connections.server'
import type { GitProvider } from '../src/lib/auth-config'
import { localModelFixture } from './local-model-fixture'
import { openSchemaConnection } from '../src/db/kysely-connection'
import { migrateDatabase, openRuntimeDatabase } from '../src/db/migrations'
import { initializeCheckpointer, openCheckpointer } from '../src/lib/checkpointer.server'
import { readMaintenanceJournal, readCompleteGeneration } from '../src/db/storage-generation'
import { ident } from '../src/db/maintenance/postgres-snapshot'
import { assertLocalStorageReady } from '../src/db/storage-readiness'
import { StudioStore } from '../src/db/studio-store'
import { KyselySteeringStore } from '../src/db/steering-store'
import { StoryRepoManager } from '../src/lib/story-repo.server'
import { EmbeddedTurnService } from '../src/lib/embedded-turn-service.server'
import { SettingsService } from '../src/lib/settings.server'
import { GitHosting } from '../src/lib/git-hosting.server'
import { PublicationService } from '../src/lib/publication.server'
import { PiVault } from '../src/lib/pi-credentials.server'
import { workerFixture } from './worker-fixture'
import type { TurnService } from '../src/lib/turn-service'

const web = fileURLToPath(new URL('..', import.meta.url))
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const key = { ownerId: 'owner', threadId: '2a5d4a7c-3c5a-4d71-9467-7d621231cbcf' }
const interruptedKey = { ...key, threadId: '3a5d4a7c-3c5a-4d71-9467-7d621231cbcf' }
const storyId = '1a5d4a7c-3c5a-4d71-9467-7d621231cbcf'
const branch = 'studio/' + key.threadId
const now = '2026-11-30T00:00:00.000Z'
const profile = { id: 'fixture', name: 'Fixture', provider: 'studio-fixture', modelId: 'scripted', thinking: 'off', scopes: ['planner', 'author', 'reviewer'] }
const character = "---\nschema: '0.1'\ntype: character\nid: character.mara\ntitle: Mara\nstatus: draft\ndecisions: []\nmotivation: Bring the boats home.\n---\nMara watches the harbor.\n"
const direction = "---\nschema: '0.1'\ntype: creative-direction\nid: creative-direction.harbor\ntitle: Harbor\nstatus: approved\ndecisions: []\npremise: A watchkeeper races the tide.\ncentral_conflict: The fleet cannot see the fog bank.\ngenre: Adventure\ntone: Quiet tension\nplayer_experience: Warn the fleet.\nscope: One evening on the quay.\n---\nMara keeps watch.\n"
const answer = { kind: 'question_set' as const, answers: [{ kind: 'free_text' as const, questionId: 'setting', text: 'Harbor' }] }

for (const backend of ['sqlite', 'postgres'] as const) test('populated ' + backend + ' cutover retains real graph history and resumes offline through current services', {
  skip: backend === 'postgres' && !process.env.NT_TEST_PG_URL, timeout: 180_000,
}, () => withDisposableState(backend, process.env.NT_TEST_PG_URL, async state => {
  const generationId = 'runtime-' + randomUUID()
  const prefix = 'studio_m4_' + createHash('sha256').update(generationId).digest('hex').slice(0, 12) + '_'
  const sourceUrl = state.options.backend === 'postgres' ? state.options.connection.connectionString! : ''
  const admin = sourceUrl ? new Pool({ connectionString: process.env.NT_TEST_PG_URL }) : undefined
  const database = sourceUrl ? new URL(sourceUrl).pathname.slice(1) : ''
  const data = state.data, workspace = state.git
  const journalPath = join(data, 'migrations', 'journal.json')
  const repo = join(workspace, 'managed', key.ownerId, storyId, 'repo')
  const worktree = join(repo, '..', 'worktrees', key.threadId)
  const interruptedWorktree = join(repo, '..', 'worktrees', interruptedKey.threadId)
  const skillsDir = join(state.root, 'skills')
  const agentDir = join(state.root, 'pi')
  const model = await localModelFixture(agentDir)
  const config = join(state.root, 'config.json')
  const previousEnv = { ...process.env }
  const env = { ...process.env, STUDIO_DATA_DIR: data, STUDIO_GIT_CACHE_DIR: workspace, DATABASE_URL: sourceUrl,
    NT_TEST_MAINTENANCE_SOURCE: sourceUrl, NT_TEST_MAINTENANCE_ADMIN: process.env.NT_TEST_PG_URL ?? '', STUDIO_AUTH_MODE: 'local',
    NT_INIT_MANAGED: '', NT_AGENT_RPC_URL: undefined, NT_AGENT_RPC_TOKEN: undefined }
  function maintenance(command: string, digest?: string, ...flags: string[]) {
    return execFileSync(process.execPath, ['--import', 'tsx', 'src/db/maintenance/cli.ts', command, config,
      '--offline-confirmed', ...(digest ? [digest] : []), ...flags], { cwd: web, env, encoding: 'utf8' }).trim()
  }
  const runtime = createPiRuntimeProvider({ agentDir, modelRuntime: await ModelRuntime.create({ authPath: join(agentDir, 'auth.json'), modelsPath: join(agentDir, 'models.json'), refreshOnCreate: false }), sessionsDir: join(data, 'pi-sessions'), retryEnabled: false })
  const question = () => model.actions.push({ name: 'ask_author', args: { allowDelegateRemaining: true, questions: [{ id: 'setting', prompt: 'Where?', options: [], allowFreeText: true, allowDelegation: true }] } })
  const complete = () => model.actions.push({ name: 'complete_turn', args: { response: 'Done.' } })
  const closeSaver = async (saver: SqliteSaver | PostgresSaver) => {
    if (saver instanceof SqliteSaver) saver.db.close()
    else await saver.end()
  }
  try {
    await mkdir(join(repo, 'story', 'characters'), { recursive: true })
    await mkdir(join(repo, 'story', 'creative-direction'))
    await mkdir(join(worktree, '..'), { recursive: true })
    await writeFile(join(repo, 'story', 'characters', 'mara.md'), character)
    await writeFile(join(repo, 'story', 'creative-direction', 'harbor.md'), direction)
    await writeFile(join(repo, 'outside.txt'), 'Preserve unrelated content\n')
    git(repo, 'init', '-qb', 'main'); git(repo, 'config', 'user.name', 'Fixture'); git(repo, 'config', 'user.email', 'fixture@example.invalid')
    git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'Original')
    const base = git(repo, 'rev-parse', 'HEAD')
    git(repo, 'worktree', 'add', '-b', branch, worktree)
    git(repo, 'worktree', 'add', '-b', 'studio/' + interruptedKey.threadId, interruptedWorktree)
    for (const name of ACTIVE_NOVELTEA_SKILLS) {
      if (name === "nt-narrative-review") {
        await mkdir(join(skillsDir, name, "references"), { recursive: true });
        for (const procedure of ["continuity.md", "player-experience.md", "narrative-craft.md"]) {
          await writeFile(join(skillsDir, name, "references", procedure), "# " + procedure + " procedure");
        }
      }
      await mkdir(join(skillsDir, name), { recursive: true }); await writeFile(join(skillsDir, name, 'SKILL.md'), '# ' + name)
    }
    const legacy = openSchemaConnection<any>(state.options)
    try {
      await migrateDatabase(legacy.db, '0003_multi_user')
      for (const id of [key.ownerId, 'other']) await legacy.db.insertInto('users').values({ id, email: id + '@example.invalid', name: id, role: 'author', createdAt: now, updatedAt: now }).execute()
      await legacy.db.insertInto('stories').values({ id: storyId, ownerId: key.ownerId, sourceKind: 'managed', title: 'Harbor', repoPath: repo, storySubdir: 'story', createdAt: now, updatedAt: now }).execute()
      await legacy.db.insertInto('threads').values([key, interruptedKey].map(k => ({ id: k.threadId, ownerId: k.ownerId, storyId, title: 'Thread', branchName: 'studio/' + k.threadId,
        worktreePath: k.threadId === key.threadId ? worktree : interruptedWorktree,
        baseSha: base, defaultMode: 'collaborative', roleOverridesJson: '{}', budgetOverridesJson: '{}', createdAt: now, updatedAt: now }))).execute()
      await legacy.db.insertInto('ownerSettings').values({ ownerId: key.ownerId, roleProfilesJson: JSON.stringify([profile]), defaultBudgetJson: '{}', updatedAt: now }).execute()
      await legacy.db.insertInto('threadMessages').values({ id: 'message', ownerId: key.ownerId, threadId: key.threadId, kind: 'author_prompt', body: 'Preserve this author prompt', commitSha: base, createdAt: now }).execute()
    } finally { await legacy.shared.close() }
    await initializeCheckpointer(state.options, data)
    const saver = await openCheckpointer(state.options, data, true)
    const roles = { planner: { model: 'studio-fixture/scripted', thinking: 'off' }, author: { model: 'studio-fixture/scripted', thinking: 'off' }, reviewer: { model: 'studio-fixture/scripted', thinking: 'off' } } as const
    const engine = new StoryEngine({ runtime: { async run(request) {
      if (request.threadId === interruptedKey.threadId) throw new Error('Simulated pre-cutover model interruption')
      return runtime.run(request)
    } }, checkpointer: saver, skillsDir, roles })
    let before, interruptedBefore
    try {
      question()
      await engine.startTurn({ ...key, storyRoot: join(worktree, 'story'), objective: 'Ask the author about the harbor', mode: 'collaborative' })
      before = await engine.inspectThread(key)
      assert.equal(before?.status, 'paused')
      assert.equal(before?.pendingAuthorPrompt?.kind, 'question_set')
      await assert.rejects(engine.startTurn({ ...interruptedKey, storyRoot: join(interruptedWorktree, 'story'), objective: 'Interrupted legacy Turn' }), /Simulated pre-cutover/)
      interruptedBefore = await engine.inspectThread(interruptedKey)
      assert.equal(interruptedBefore?.status, 'interrupted')
    } finally { engine.close(); await closeSaver(saver) }
    assert.ok(before?.checkpointId)
    assert.ok(interruptedBefore?.checkpointId)
    assert.deepEqual(model.failures, [])
    const legacySessionId = randomUUID()
    const legacyDir = join(data, 'pi-sessions', ...[key.ownerId, key.threadId].map(piSessionPathSegment))
    const legacyName = '2026-11-30T00-00-00_' + legacySessionId + '.jsonl'
    const legacyBytes = JSON.stringify({ type: 'session', version: 3, id: legacySessionId, cwd: legacyDir }) + '\n'
    await writeFile(join(legacyDir, legacyName), legacyBytes, { mode: 0o600 })
    await writeFile(config, JSON.stringify({ designRevision: '165291b', generationId, observedAt: now, paths: {
      data, workspace, dataStage: join(data, 'migrations', 'stage'), gitStage: join(workspace, '.cutover-stage'),
      backup: join(state.root, 'backup'), manifestPath: join(state.root, 'manifest.json'), journalPath, configuration: [config],
    }, deployment: { kind: 'local' }, database: backend === 'postgres'
      ? { backend, sourceUrlEnv: 'NT_TEST_MAINTENANCE_SOURCE', adminUrlEnv: 'NT_TEST_MAINTENANCE_ADMIN', storagePath: state.root, grantController: false }
      : { backend }, decisions: { selectedAccounts: [], publicationTargets: [] } }), { mode: 0o600 })
    const digest = maintenance('prepare').match(/[a-f0-9]{64}$/)?.[0]
    assert.ok(digest)
    for (const command of ['stage', 'activate', 'verify']) maintenance(command, digest)
    assert.throws(() => maintenance('release', digest, '--release-approved'), /requires verified integrity and sparse alignment/)
    maintenance('align-sparse', digest)
    assert.equal(await readFile(join(legacyDir, piSessionPathSegment(legacySessionId), legacyName), 'utf8'), legacyBytes)
    const journal = await readMaintenanceJournal(journalPath)
    assert.ok(journal.steps.VERIFIED && journal.steps.SPARSE_ALIGNED)
    await assert.rejects(readCompleteGeneration(journalPath), /not COMPLETE/)
    assert.throws(() => maintenance('release', digest), /release requires explicit approval/)
    assert.throws(() => maintenance('release', '0'.repeat(64), '--release-approved'), /approved plan digest differs/)
    if (admin) {
      const status = await admin.query('select datallowconn from pg_database where datname = $1', [database])
      assert.equal(status.rows[0]?.datallowconn, false, 'offline alignment must not admit connections')
    }
    const alignment = join(data, 'migrations', 'stage', 'sparse-alignment.json')
    const evidence = await readFile(alignment)
    await writeFile(alignment, Buffer.concat([evidence, Buffer.from(' ')]))
    assert.throws(() => maintenance('release', digest, '--release-approved'), /sparse alignment evidence changed/)
    await writeFile(alignment, evidence)
    const target = JSON.parse(await readFile(join(state.root, 'manifest.json'), 'utf8')).inventory.groups[0].target
    const storyFile = join(target, 'worktrees', key.threadId, 'story', 'characters', 'mara.md')
    const originalStory = await readFile(storyFile)
    await writeFile(storyFile, 'Unverified change')
    assert.throws(() => maintenance('release', digest, '--release-approved'), /aligned Git storage differs/)
    await writeFile(storyFile, originalStory)
    const receipt = join(workspace, 'storage-generation.json')
    const receiptBytes = await readFile(receipt)
    await writeFile(receipt, JSON.stringify({ ...JSON.parse(receiptBytes.toString()), generationId: 'wrong-generation' }))
    assert.throws(() => maintenance('release', digest, '--release-approved'))
    await writeFile(receipt, receiptBytes)
    const preload = join(state.root, 'release-fault.mjs')
    await writeFile(preload, "import {subscribe} from 'node:diagnostics_channel';subscribe('noveltea.maintenance.boundary',event=>{if(event===process.env.CERT_FAULT)process.kill(process.pid,'SIGKILL')})")
    const crash = (fault: string) => {
      const result = spawnSync(process.execPath, ['--import', 'tsx', '--import', preload, 'src/db/maintenance/cli.ts',
        'release', config, '--offline-confirmed', digest, '--release-approved'], { cwd: web, env: { ...env, CERT_FAULT: fault }, encoding: 'utf8' })
      assert.equal(result.signal, 'SIGKILL', result.stderr)
    }
    crash(admin ? 'release:connections-enabled' : 'release:before-complete')
    await assert.rejects(readCompleteGeneration(journalPath), /not COMPLETE/)
    if (admin) {
      // A failed retry must re-fence connections left open by the crash.
      await writeFile(alignment, Buffer.concat([evidence, Buffer.from(' ')]))
      assert.throws(() => maintenance('release', digest, '--release-approved'), /sparse alignment evidence changed/)
      const status = await admin.query('select datallowconn from pg_database where datname = $1', [database])
      assert.equal(status.rows[0]?.datallowconn, false)
      await writeFile(alignment, evidence)
    }
    // Retry from the real interrupted release. The release commit is atomic;
    // if the process dies immediately afterwards, the runtime may start.
    crash('release:after-complete')
    assert.equal((await readCompleteGeneration(journalPath)).generationId, generationId)
    assert.throws(() => maintenance('release', digest, '--release-approved'))
    process.env.STUDIO_DATA_DIR = data
    process.env.STUDIO_GIT_CACHE_DIR = workspace
    process.env.DATABASE_URL = sourceUrl
    delete process.env.NT_INIT_MANAGED
    delete process.env.NT_AGENT_RPC_URL
    delete process.env.NT_AGENT_RPC_TOKEN
    const connection = await openRuntimeDatabase(state.options, true)
    const activeSaver = await openCheckpointer(state.options, data, true)
    try {
      const verify = () => assertLocalStorageReady(connection.db, journalPath, workspace, state.options, data)
      await verify()
      const store = new StudioStore(connection.shared)
      const row = await store.getThread(key.ownerId, key.threadId)
      assert.notEqual(row.worktreePath, worktree)
      assert.equal(row.baseSha, base)
      assert.equal(row.storyId, storyId)
      assert.equal(git(row.worktreePath, 'rev-parse', 'HEAD'), base)
      assert.equal(git(row.worktreePath, 'show', 'HEAD:outside.txt'), 'Preserve unrelated content')
      assert.deepEqual(JSON.parse((await store.getSettings(key.ownerId)).roleProfilesJson), [profile])
      assert.equal((await store.listMessages(key.ownerId, key.threadId))[0]?.body, 'Preserve this author prompt')
      const hosting = new GitHosting({}, async () => { throw new Error('Unexpected Git authorization') })
      const repos = new StoryRepoManager(store, data, 'local', hosting, { workspaceDir: workspace })
      const settings = new SettingsService(store, async () => ({ models: [{ provider: 'studio-fixture', id: 'scripted', thinkingLevels: ['off'] }], message: null }))
      const turns = new EmbeddedTurnService(store, repos, settings, { runtime, checkpointer: activeSaver, skillsDir, steeringStore: new KyselySteeringStore(connection.shared) })
      await turns.recoverInterruptedThreads()
      const migrated = await turns.inspectThread(key, true)
      assert.equal(migrated.inspection?.checkpointId, before.checkpointId)
      assert.equal(migrated.inspection?.storyRoot, join(row.worktreePath, 'story'))
      assert.deepEqual(migrated.inspection?.pendingAuthorPrompt, before.pendingAuthorPrompt)
      assert.deepEqual(migrated.inspection?.checkpoints.map(c => c.checkpointId), before.checkpoints.map(c => c.checkpointId))
      assert.equal((await turns.inspector.catalog(key, base)).valid, true)
      const worker = await workerFixture({ store, turns, repos, inspector: turns.inspector, publication: new PublicationService(store, repos, turns, hosting),
        vault: new PiVault(connection.shared, Buffer.alloc(32, 5)) }, hosting, undefined, verify)
      try {
        const service: TurnService = worker.turns
        await assert.rejects(service.inspectThread({ ...key, ownerId: 'other' }))
        assert.equal((await service.inspectThread(key)).inspection?.checkpointId, before.checkpointId)
        const settle = async (target = key) => {
          for (let attempt = 0; attempt < 300; attempt++) {
            const view = await service.inspectThread(target)
            if (!view.busy) return view
            await delay(20)
          }
          throw new Error('Turn did not settle')
        }
        complete()
        await service.resumeTurn({ ...key, checkpointId: before.checkpointId, response: answer })
        assert.equal((await settle()).inspection?.status, 'completed')
        const fork = await service.forkThread({ ...key, title: 'Historical fork', checkpointId: before.checkpointId })
        assert.equal((await store.getThread(key.ownerId, fork.threadId)).forkedFromCheckpointId, before.checkpointId)
        assert.equal((await service.inspectThread({ ...key, threadId: fork.threadId })).inspection?.status, 'paused')
        complete()
        await service.resumeTurn({ ...key, checkpointId: before.checkpointId, response: answer, rewind: true })
        assert.equal((await settle()).inspection?.status, 'completed')
        const interrupted = await service.inspectThread(interruptedKey, true)
        assert.equal(interrupted.inspection?.status, 'interrupted')
        assert.equal(interrupted.inspection?.checkpointId, interruptedBefore.checkpointId)
        complete()
        await service.resumeTurn(interruptedKey)
        assert.equal((await settle(interruptedKey)).inspection?.status, 'completed')
        assert.deepEqual(model.failures, [])
        assert.equal(model.actions.length, 0)
        assert.equal(await readFile(join(row.worktreePath, 'story', 'characters', 'mara.md'), 'utf8'), character)
      } catch (error) { if (error instanceof Response) throw new Error('Worker RPC: ' + error.status + ' ' + await error.text()); throw error } finally { await worker.close() }
      // Exercise the actual current catalog and Publication paths on this same
      // migrated deployment. Only loopback Git providers receive credentials.
      for (const kind of ['github', 'gitlab'] as const) {
        const host = await gitHostFixture(true, { 'characters/mara.md': character, 'creative-direction/harbor.md': direction })
        const connections = new GitConnectionService(connection.shared, Buffer.alloc(32, 7), async () => { throw new Error('Unexpected refresh') })
        const grant = { accessToken: host.token, refreshToken: null, scope: 'api', tokenType: 'bearer', accessExpiresAt: null, refreshExpiresAt: null }
        const providerFor = (provider: GitProvider) => host.providers[provider]
        const webHosting = new GitHosting(host.providers, async () => { throw new Error('Login credential fallback forbidden') }, connections, store)
        const remoteWorker = await workerFixture({ store, turns, repos, inspector: turns.inspector,
          publication: new PublicationService(store, repos, turns, hosting, providerFor),
          vault: new PiVault(connection.shared, Buffer.alloc(32, 5)) }, webHosting, providerFor, verify)
        try {
          const first = await connections.authorizeIndependent(key.ownerId, kind, { id: 'fixture-first', name: 'First' }, grant)
          const second = await connections.authorizeIndependent(key.ownerId, kind, { id: 'fixture-second', name: 'Second' }, grant)
          const registered = await store.registerRemote(key.ownerId, kind, first.id, { id: '10', fullName: 'org/repo', defaultBranch: 'main' })
          const input = { sourceKind: kind, repositoryId: registered.id, remoteRepoId: '10', title: 'New Story', storySubdir: kind === 'github' ? 'story' : 'new/story' }
          if (kind === 'gitlab') {
            git(host.bare, 'update-ref', '-d', 'refs/heads/main')
            await assert.rejects(remoteWorker.repos.createStory(key.ownerId, { ...input, initialize: true }), error => error instanceof Response && error.status === 409)
            const story = await remoteWorker.repos.createStory(key.ownerId, { ...input, initialize: true, bootstrap: { consent: true } })
            const intent = await store.bootstrapIntent(key.ownerId, registered.id)
            assert.equal(intent?.state, 'confirmed')
            assert.equal(git(host.bare, 'ls-tree', '-r', 'refs/heads/main'), '')
            assert.equal(story.initializationBaseSha, intent?.proposedSha)
            continue
          }
          const story = await remoteWorker.repos.createStory(key.ownerId, { ...input, importPin: { commit: host.firstSha, branch: 'main' } })
          const [thread] = await store.listThreads(key.ownerId, story.id)
          assert.ok(thread)
          const remoteKey = { ownerId: key.ownerId, threadId: thread.id }
          assert.equal(thread.baseSha, host.firstSha)
          assert.equal(thread.publicationTargetBranch, 'main')
          await writeFile(join(thread.worktreePath, 'story/characters/mara.md'), character.replace('watches', 'guards'))
          git(thread.worktreePath, 'add', '.')
          git(thread.worktreePath, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Change')
          const head = git(thread.worktreePath, 'rev-parse', 'HEAD')
          assert.deepEqual((await remoteWorker.publication.preview(remoteKey)).blockers, [])
          const published = await remoteWorker.publication.publish(remoteKey, { commitSha: head, confirmProtectedCanon: true })
          assert.equal(published.linked?.headSha, head)
          assert.equal(git(host.bare, 'rev-parse', thread.branchName), head)
          const linked = await store.getPublication(key.ownerId, thread.id)
          assert.equal(linked?.phase, 'linked')
          assert.equal(linked?.targetBranch, 'main')
          await connections.disconnect(key.ownerId, first.id)
          await assert.rejects(remoteWorker.publication.preview(remoteKey))
          const requests = host.requests.length
          assert.equal((await remoteWorker.inspector.catalog(remoteKey, head)).valid, true)
          assert.equal(host.requests.length, requests, 'retained revision inspection is offline')
          await connections.rebind(key.ownerId, registered.id, second.id, providerFor)
          assert.equal((await store.getRepository(key.ownerId, registered.id))?.connectionId, second.id)
          assert.equal((await remoteWorker.publication.publish(remoteKey, { commitSha: head, confirmProtectedCanon: true })).linked?.number, published.linked?.number)
          assert.deepEqual(await store.getPublication(key.ownerId, thread.id).then(p => [p?.id, p?.headSha, p?.targetBranch]), [linked?.id, head, 'main'])
          await remoteWorker.turns.catalogLifecycle(key.ownerId, 'story', story.id, 'archive')
          await assert.rejects(remoteWorker.turns.startTurn({ ...remoteKey, objective: 'Must not run' }))
          await remoteWorker.turns.catalogLifecycle(key.ownerId, 'story', story.id, 'restore')
          await assert.rejects(remoteWorker.turns.catalogLifecycle('other', 'story', story.id, 'delete'))
          await remoteWorker.turns.catalogLifecycle(key.ownerId, 'story', story.id, 'delete')
          assert.equal(git(host.bare, 'rev-parse', thread.branchName), head, 'local deletion cannot mutate published remote')
        } catch (error) { if (error instanceof Response) throw new Error('Git fixture: ' + error.status + ' ' + await error.text()); throw error }
        finally { await remoteWorker.close(); await host.close() }
      }
    } finally { await closeSaver(activeSaver); await connection.shared.close() }
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in previousEnv)) delete process.env[name]
    Object.assign(process.env, previousEnv)
    await model.close()
    if (admin) {
      try {
        const names = (await admin.query<{ datname: string }>('select datname from pg_database where left(datname,$1)=$2', [prefix.length, prefix])).rows
        for (const { datname } of names) await admin.query('drop database ' + ident(datname))
      } finally { await admin.end() }
    }
  }
}))
