import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite'
import { convertSqliteCheckpoints } from '../src/db/maintenance/checkpoints'

const key = JSON.stringify(['owner', 'thread'])
const oldRoot = '/cache/remotes/owner/story/worktrees/thread/book'
const newRoot = '/cache/remotes/owner/repo/worktrees/thread/book'
const roots = [{ ownerId: 'owner', threadId: 'thread', oldRoot, newRoot }]
const generation = { generationId: 'test', manifestSha256: 'a'.repeat(64), schemaVersion: '0005_repository_catalog' as const }
const now = '2026-11-30T00:00:00.000Z'

async function fixture(badRoot = oldRoot, extraMetadata: Record<string, unknown> = { objective: "Historical " + oldRoot }) {
  const db = new Database(':memory:')
  const saver = new SqliteSaver(db)
  const config = { configurable: { thread_id: key, checkpoint_ns: '' } }
  const checkpoint = {
    v: 4, id: 'checkpoint-1', ts: now, channel_versions: { storyRoot: 1, turn: 1, objective: 1 }, versions_seen: {},
    channel_values: { storyRoot: oldRoot, turn: { storyRoot: badRoot, objective: oldRoot }, objective: 'Keep ' + oldRoot },
  }
  const saved = await saver.put(config, checkpoint, { source: 'input', step: 0, parents: {}, ...extraMetadata })
  const send = { node: 'independent_review', args: { state: { storyRoot: oldRoot, objective: oldRoot, turn: { storyRoot: oldRoot } } } }
  await saver.putWrites(saved, [['__pregel_tasks', send], ['objective', oldRoot]], 'task', 'review:0')
  return { db, saver, saved }
}
test('SQLite checkpoint conversion preserves IDs, pending sends, author text and receipt', async () => {
  const { db, saver, saved } = await fixture()
  try {
    const before = await saver.getTuple(saved)
    await convertSqliteCheckpoints(db, roots, generation, now)
    const after = await saver.getTuple(saved)
    assert.deepEqual(after?.config, before?.config)
    assert.deepEqual(after?.metadata, before?.metadata)
    assert.deepEqual(after?.checkpoint.channel_versions, before?.checkpoint.channel_versions)
    assert.deepEqual(after?.checkpoint.channel_values, { storyRoot: newRoot, turn: { storyRoot: newRoot, objective: oldRoot }, objective: 'Keep ' + oldRoot })
    assert.deepEqual(after?.pendingWrites, [['task', '__pregel_tasks', { node: 'independent_review', args: { state: { storyRoot: newRoot, objective: oldRoot, turn: { storyRoot: newRoot } } } }], ['task', 'objective', oldRoot]])
    assert.deepEqual(db.prepare('select generation_id, manifest_sha256 from studio_storage_generation').get(), { generation_id: 'test', manifest_sha256: 'a'.repeat(64) })
  } finally { db.close() }
})
test('SQLite conversion rolls back all changes and receipt on a mismatched machine root', async () => {
  const { db, saver, saved } = await fixture('/cache/another-owner')
  try {
    const before = await saver.getTuple(saved)
    await assert.rejects(convertSqliteCheckpoints(db, roots, generation, now), /root/)
    assert.deepEqual(await saver.getTuple(saved), before)
    assert.equal(db.prepare("select name from sqlite_master where name = 'studio_storage_generation'").get(), undefined)
  } finally { db.close() }
})

test('unclassified path-bearing channel fails closed and preserves physical pending writes', async () => {
  const { db, saver, saved } = await fixture()
  try {
    await saver.putWrites(saved, [['unknown_machine_input', { location: oldRoot }]], 'unexpected-task')
    const before = db.prepare('select * from writes order by task_id, idx').all()
    await assert.rejects(convertSqliteCheckpoints(db, roots, generation, now), /unclassified legacy path/)
    assert.deepEqual(db.prepare('select * from writes order by task_id, idx').all(), before)
  } finally { db.close() }
})

test('earliest StateGraph input checkpoint retains the initial turn and author objective', async () => {
  const db = new Database(':memory:')
  try {
    const saver = new SqliteSaver(db)
    // Shape captured from the pinned real StateGraph before its start node runs.
    const saved = await saver.put({ configurable: { thread_id: key, checkpoint_ns: '' } }, {
      v: 4, id: 'initial', ts: now, channel_versions: { __start__: 1 }, versions_seen: { __input__: {} },
      channel_values: { __start__: { turn: { storyRoot: oldRoot, objective: oldRoot } }, __pregel_tasks: [] },
    }, { source: 'input', step: -1, parents: {} })
    await saver.putWrites(saved, [['turn', { storyRoot: oldRoot, objective: oldRoot }]], 'start')
    await convertSqliteCheckpoints(db, roots, generation, now)
    const after = await saver.getTuple(saved)
    assert.deepEqual(after?.checkpoint.channel_values, { __start__: { turn: { storyRoot: newRoot, objective: oldRoot } }, __pregel_tasks: [] })
    assert.deepEqual(after?.pendingWrites, [['start', 'turn', { storyRoot: newRoot, objective: oldRoot }]])
  } finally { db.close() }
})

test('SQLite rejects unclassified metadata before issuing a generation receipt', async () => {
  const { db, saver, saved } = await fixture(oldRoot, { objective: 'Historical ' + oldRoot, runtime: { root: oldRoot } })
  try {
    const before = await saver.getTuple(saved)
    const physical = db.prepare('select * from checkpoints').all()
    await assert.rejects(convertSqliteCheckpoints(db, roots, generation, now), /unclassified legacy path in checkpoint metadata/)
    assert.deepEqual(await saver.getTuple(saved), before)
    assert.deepEqual(db.prepare('select * from checkpoints').all(), physical)
    assert.equal(db.prepare("select name from sqlite_master where name = 'studio_storage_generation'").get(), undefined)
  } finally { db.close() }
})
