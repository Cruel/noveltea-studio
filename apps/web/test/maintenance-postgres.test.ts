import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Pool } from 'pg'
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres'
import { withDisposableState } from './migration-certification/disposable-state'
import { convertPostgresCheckpoints } from '../src/db/maintenance/checkpoints'

const url = process.env.NT_TEST_PG_URL
const oldRoot = '/cache/old/thread/story'
const newRoot = '/cache/new/thread/story'
const roots = [{ ownerId: 'owner', threadId: 'thread', oldRoot, newRoot }]
const generation = { generationId: 'test', manifestSha256: 'b'.repeat(64), schemaVersion: '0005_repository_catalog' as const }
const now = '2026-11-30T00:00:00.000Z'
test('Postgres rewrites shared channel blobs once and retains checkpoint ancestry and task paths',
  { skip: !url }, () => withDisposableState('postgres', url, async state => {
    if (state.options.backend !== 'postgres') throw new Error('wrong backend')
    const pool = new Pool(state.options.connection)
    const saver = new PostgresSaver(pool, undefined, { schema: 'studio_checkpoints' })
    try {
      await saver.setup()
      const config = { configurable: { thread_id: JSON.stringify(['owner', 'thread']), checkpoint_ns: '' } }
      const one = { v: 4, id: '001', ts: now, channel_versions: { storyRoot: 1, objective: 1 }, versions_seen: {},
        channel_values: { storyRoot: oldRoot, objective: 'Preserve ' + oldRoot } }
      const historical = { objective: 'Historical ' + oldRoot }
      const unclassified = { runtime: { root: oldRoot } }
      const first = await saver.put(config, one, { source: 'input', step: 0, parents: {}, ...historical }, one.channel_versions)
      const second = await saver.put(first, { ...one, id: '002' }, { source: 'loop', step: 1, parents: {}, ...historical, ...unclassified }, {})
      await saver.putWrites(second, [['__pregel_tasks', { node: 'independent_review', args: { state: { storyRoot: oldRoot, objective: oldRoot } } }]], 'task', 'review:1')
      const before = await saver.getTuple(second)
      const firstBefore = await saver.getTuple(first)
      const rows = await pool.query('select task_id, task_path, idx from studio_checkpoints.checkpoint_writes')
      await assert.rejects(convertPostgresCheckpoints(pool, roots, generation, now), /unclassified legacy path in checkpoint metadata/)
      assert.deepEqual(await saver.getTuple(second), before)
      assert.equal((await pool.query("select to_regclass('studio_checkpoints.studio_storage_generation') as receipt")).rows[0]?.receipt, null)
      await pool.query("update studio_checkpoints.checkpoints set metadata = metadata - 'runtime'")
      const approved = await saver.getTuple(second)
      await convertPostgresCheckpoints(pool, roots, generation, now)
      const after = await saver.getTuple(second)
      assert.deepEqual(after?.metadata, approved?.metadata)
      assert.deepEqual((await saver.getTuple(first))?.metadata, firstBefore?.metadata)
      assert.deepEqual(after?.parentConfig, before?.parentConfig)
      assert.deepEqual(after?.config, before?.config)
      assert.deepEqual(after?.checkpoint.channel_values, { storyRoot: newRoot, objective: 'Preserve ' + oldRoot })
      assert.deepEqual((await saver.getTuple(first))?.checkpoint.channel_values, after?.checkpoint.channel_values)
      assert.deepEqual(after?.pendingWrites, [['task', '__pregel_tasks', { node: 'independent_review', args: { state: { storyRoot: newRoot, objective: oldRoot } } }]])
      assert.deepEqual((await pool.query('select task_id, task_path, idx from studio_checkpoints.checkpoint_writes')).rows, rows.rows)
      assert.equal((await pool.query('select generation_id from studio_checkpoints.studio_storage_generation')).rows[0]?.generation_id, 'test')
    } finally { await pool.end() }
  }))
