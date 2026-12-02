// Executed only in a disposable agent container before maintenance.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { ACTIVE_NOVELTEA_SKILLS, StoryEngine, createPiRuntimeProvider } from '@noveltea/engine'
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite'
import { initializeSchema } from '../src/db/maintenance/legacy-fixture-init'
import { databaseOptions } from '../src/db/options'
import { openSchemaConnection } from '../src/db/kysely-connection'
import { openCheckpointer } from '../src/lib/checkpointer.server'
import { localModelFixture } from './local-model-fixture'

const key = { ownerId: 'cert-migrated', threadId: '9f0b1132-09ab-46bc-bb17-7db3ef6bc67b' }
const storyId = 'f109c014-0e1d-4cc5-b9e0-1b83c34816c6'
const repo = '/cache/managed/' + key.ownerId + '/' + storyId + '/repo'
const worktree = join(repo, '..', 'worktrees', key.threadId)
const storyRoot = join(worktree, 'story')
const branch = 'studio/' + key.threadId
const now = '2026-11-30T00:00:00.000Z'
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const record = "---\nschema: '0.1'\ntype: character\nid: character.mara\ntitle: Mara\nstatus: draft\ndecisions: []\nmotivation: Keep watch.\n---\nMara watches the harbor.\n"
const direction = "---\nschema: '0.1'\ntype: creative-direction\nid: creative-direction.harbor\ntitle: Harbor\nstatus: approved\ndecisions: []\npremise: A watchkeeper races the tide.\ncentral_conflict: The fleet cannot see the fog bank.\ngenre: Adventure\ntone: Quiet tension\nplayer_experience: Warn the fleet.\nscope: One evening on the quay.\n---\nMara keeps watch.\n"
await mkdir(join(repo, 'story', 'characters'), { recursive: true })
await mkdir(join(repo, 'story', 'creative-direction'))
await writeFile(join(repo, 'story/creative-direction/harbor.md'), direction)
await mkdir(join(worktree, '..'), { recursive: true })
await writeFile(join(repo, 'story/characters/mara.md'), record)
await writeFile(join(repo, 'outside.txt'), 'Unrelated content')
git(repo, 'init', '-qb', 'main'); git(repo, 'config', 'user.name', 'Fixture'); git(repo, 'config', 'user.email', 'fixture@example.invalid')
git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'Original')
const base = git(repo, 'rev-parse', 'HEAD')
git(repo, 'worktree', 'add', '-b', branch, worktree)
await initializeSchema('migrate')
const options = databaseOptions()
const conn = openSchemaConnection<any>(options)
try {
  for (const id of [key.ownerId, 'cert-other']) await conn.db.insertInto('users').values({ id, email: id + '@example.invalid', name: id, role: 'author', createdAt: now, updatedAt: now }).execute()
  await conn.db.insertInto('stories').values({ id: storyId, ownerId: key.ownerId, sourceKind: 'managed', title: 'Migrated fixture', repoPath: repo, storySubdir: 'story', createdAt: now, updatedAt: now }).execute()
  await conn.db.insertInto('threads').values({ id: key.threadId, ownerId: key.ownerId, storyId, title: 'Retained Thread', branchName: branch, worktreePath: worktree,
    baseSha: base, defaultMode: 'collaborative', roleOverridesJson: '{}', budgetOverridesJson: '{}', createdAt: now, updatedAt: now }).execute()
  await conn.db.insertInto('threadMessages').values({ id: 'cert-message', ownerId: key.ownerId, threadId: key.threadId, kind: 'author_prompt', body: 'Retained Compose message', commitSha: base, createdAt: now }).execute()
} finally { await conn.shared.close() }
const skillsDir = '/tmp/cert-skills', agentDir = '/tmp/cert-pi'
for (const name of ACTIVE_NOVELTEA_SKILLS) {
  if (name === "nt-narrative-review") {
    await mkdir(join(skillsDir, name, "references"), { recursive: true });
    for (const procedure of ["continuity.md", "player-experience.md", "narrative-craft.md"]) {
      await writeFile(join(skillsDir, name, "references", procedure), "# " + procedure + " procedure");
    }
  }
  await mkdir(join(skillsDir, name), { recursive: true }); await writeFile(join(skillsDir, name, 'SKILL.md'), '# ' + name)
}
const model = await localModelFixture(agentDir)
const saver = await openCheckpointer(options, '/data', true)
const roles = { planner: { model: 'studio-fixture/scripted', thinking: 'off' }, author: { model: 'studio-fixture/scripted', thinking: 'off' }, reviewer: { model: 'studio-fixture/scripted', thinking: 'off' } } as const
const runtime = createPiRuntimeProvider({ agentDir, modelRuntime: await ModelRuntime.create({ authPath: join(agentDir, 'auth.json'), modelsPath: join(agentDir, 'models.json'), refreshOnCreate: false }),
  sessionsDir: '/data/pi-sessions', retryEnabled: false })
const engine = new StoryEngine({ runtime, checkpointer: saver, roles, skillsDir, tracing: { enabled: false } })
try {
  model.actions.push({ name: 'ask_author', args: { allowDelegateRemaining: true, questions: [{ id: 'setting', prompt: 'Where?', options: [], allowFreeText: true, allowDelegation: true }] } })
  await engine.startTurn({ ...key, storyRoot, objective: 'Compose migration question', mode: 'collaborative' })
  const view = await engine.inspectThread(key)
  assert.equal(view?.status, 'paused')
  assert.ok(view?.checkpointId)
  assert.deepEqual(model.failures, [])
  assert.equal(model.actions.length, 0)
  await writeFile('/data/cert-runtime-fixture.json', JSON.stringify({ ...key, storyId, checkpointId: view.checkpointId, base, checkpoints: view.checkpoints.map(c => c.checkpointId) }), { mode: 0o600 })
} finally {
  engine.close()
  if (saver instanceof SqliteSaver) saver.db.close(); else await saver.end()
  await model.close()
}
