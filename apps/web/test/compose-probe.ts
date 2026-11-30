// Executed inside the disposable trusted agent container by certify-compose.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { SandboxClient, requiredSandboxFactory, resolveInstalledSkills } from '@noveltea/engine'
import { openRuntimeDatabase } from '../src/db/migrations'
import { databaseOptions } from '../src/db/options'
import { StudioStore } from '../src/db/studio-store'
import { AgentRpcClient, RemoteTurnService } from '../src/lib/remote-turn-service.server'

const connection = await openRuntimeDatabase(databaseOptions())
try {
  const store = new StudioStore(connection.shared)
  const migrated = process.env.NT_CERT_MIGRATED === '1'
    ? JSON.parse(await readFile('/data/cert-runtime-fixture.json', 'utf8')) as { ownerId: string; threadId: string; storyId: string; checkpointId: string; base: string; checkpoints: string[] }
    : null
  const owner = migrated?.ownerId ?? 'cert-' + randomUUID()
  const other = 'cert-' + randomUUID()
  for (const id of [owner, other]) await store.ensureUser({ id, name: id, email: id + '@test.invalid', role: 'author' })
  const rpc = new AgentRpcClient({ url: 'http://127.0.0.1:3001', token: process.env.NT_AGENT_RPC_TOKEN! })
  const story = migrated ? await store.getStory(owner, migrated.storyId) : await rpc.call('createStory', owner, { sourceKind: 'managed', title: 'Compose certification' }, null)
  const thread = migrated ? await store.getThread(owner, migrated.threadId) : (await store.listThreads(owner, story.id))[0]
  assert.ok(thread)
  assert.equal(story.storySubdir, 'story')
  const key = { ownerId: owner, threadId: thread.id }
  const turns = new RemoteTurnService(rpc)
  if (migrated) {
    const view = await turns.inspectThread(key, true)
    assert.equal(view.inspection?.status, 'paused')
    assert.equal(view.inspection?.checkpointId, migrated.checkpointId)
    assert.deepEqual(view.inspection?.checkpoints.map(c => c.checkpointId), migrated.checkpoints)
    assert.equal(view.inspection?.storyRoot, join(thread.worktreePath, story.storySubdir))
    assert.equal(thread.baseSha, migrated.base)
    assert.ok(view.messages.some(m => m.body === 'Retained Compose message'))
  }
  await assert.rejects(turns.inspectThread({ ...key, ownerId: other }), e => e instanceof Response && e.status === 404)
  const stream = await turns.eventResponse(key, new AbortController().signal)
  assert.equal(stream.status, 200)
  const reader = stream.body!.getReader()
  try { assert.match(new TextDecoder().decode((await reader.read()).value), /^event: snapshot/) }
  finally { await reader.cancel() }
  const catalog = await rpc.call('catalog', owner, thread.id)
  assert.equal(catalog.revision, thread.baseSha ?? catalog.revision)
  if (migrated) {
    assert.equal(catalog.valid, true)
    assert.ok(catalog.records.some(r => r.id === 'character.mara'))
  }
  const client = new SandboxClient(process.env.NT_SANDBOX_SOCKET!, process.env.NT_SANDBOX_TOKEN_FILE!)
  const ro = { ...key, mode: 'ro' as const }
  const rw = { ...key, mode: 'rw' as const }
  await assert.rejects(client.acquire({ ...ro, ownerId: other }))
  const [first, second] = await Promise.all([client.acquire(ro), client.acquire(ro)])
  assert.equal(first, second)
  try {
    await client.execute(ro, first, 'ls', {})
    if (migrated) await client.execute(ro, first, 'read', { path: 'characters/mara.md' })
    await assert.rejects(client.execute(ro, first, 'write', { path: 'no.md', content: 'no' }))
    await assert.rejects(client.execute(ro, first, 'read', { path: '../.git' }))
  } finally { await client.dispose(ro, first) }
  const factory = requiredSandboxFactory()
  assert.ok(factory)
  const root = join(thread.worktreePath, story.storySubdir)
  const inventory = await resolveInstalledSkills({})
  const backend = await factory({ ...key, storyRoot: root, step: 'author', installedSkills: inventory })
  try {
    await assert.rejects(client.acquire(rw))
    await backend.write({ path: 'certification.md', content: 'Sandbox writer reached the actual Compose cache.' })
    assert.match(await readFile(join(root, 'certification.md'), 'utf8'), /actual Compose cache/)
  } finally { await backend.dispose!() }
  // New writer acquisition proves the previous author step released its lease.
  const next = await client.acquire(rw)
  try { await client.execute(rw, next, 'delete', { path: 'certification.md' }) }
  finally { await client.dispose(rw, next) }
  if (migrated) {
    const fork = await turns.forkThread({ ...key, checkpointId: migrated.checkpointId, title: 'Migrated Compose fork' })
    assert.equal((await turns.inspectThread({ ownerId: owner, threadId: fork.threadId })).inspection?.status, 'paused')
    assert.equal((await store.getThread(owner, fork.threadId)).forkedFromCheckpointId, migrated.checkpointId)
  } else await turns.deleteThread(key)
  console.log('Compose agent RPC, native Inspector, owner isolation and real mode-split sandbox verified.')
} finally { await connection.shared.close() }
