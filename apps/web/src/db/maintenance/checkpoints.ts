import { maintenanceBoundary } from './boundary'
// One-time 0005 converter. Do not import from runtime startup.
import { isDeepStrictEqual } from 'node:util'
import { isAbsolute, normalize } from 'node:path'
import type Database from 'better-sqlite3'
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite'
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres'
import type { Pool } from 'pg'
import type { StorageGeneration } from '../migrations/cutover'

export interface ThreadRootMapping {
  ownerId: string
  threadId: string
  oldRoot: string
  newRoot: string
}
type Saver = SqliteSaver | PostgresSaver
type Serde = Saver['serde']
type RowKey = { thread_id: string; checkpoint_ns: string; checkpoint_id: string }
type CheckpointRow = RowKey & { parent_checkpoint_id: string | null; type: string; checkpoint: Buffer; metadata: Buffer }
type WriteRow = RowKey & { task_id: string; idx: number; channel: string; type: string; value: Buffer }
type ObjectValue = Record<string, unknown>
const own = (value: object, key: string) => Object.hasOwn(value, key)
const record = (value: unknown): value is ObjectValue =>
  value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
function fail(reason: string): never { throw new Error('Checkpoint cutover: ' + reason) }

// The pinned saver revives Send as {node,args,timeout?}; preserving this
// exact wire representation is essential for replay and pending task ordering.
const tasks = '__pregel_tasks'
const historicalChannels = new Set([
  'objective', 'plan', 'pendingAuthorPrompt', 'authorResponses', 'reviewerFeedback',
  'validationFeedback', 'plannerContext', 'completedLenses', 'lensResults',
])
function containsOldRoot(value: unknown, roots: readonly ThreadRootMapping[], seen = new Set<object>()): boolean {
  if (typeof value === 'string') return roots.some(root => root.oldRoot !== root.newRoot && value.includes(root.oldRoot))
  if (value === null || typeof value !== 'object' || seen.has(value)) return false
  seen.add(value)
  if (value instanceof Map) return [...value].some(([k, v]) => containsOldRoot(k, roots, seen) || containsOldRoot(v, roots, seen))
  if (value instanceof Set) return [...value].some(v => containsOldRoot(v, roots, seen))
  if (value instanceof Uint8Array) return roots.some(root => root.oldRoot !== root.newRoot && Buffer.from(value).includes(root.oldRoot))
  return Object.entries(value).some(([k, v]) => containsOldRoot(k, roots, seen) || containsOldRoot(v, roots, seen))
}

export type RetainedObserver = (root: ThreadRootMapping, channel: string, value: unknown) => void
function transformer(roots: readonly ThreadRootMapping[], observe?: RetainedObserver) {
  const mappings = new Map<string, ThreadRootMapping>()
  const oldRoots = new Set<string>(), newRoots = new Set<string>()
  for (const root of roots) {
    if (!root.ownerId || !root.threadId || [root.oldRoot, root.newRoot].some(p => !isAbsolute(p) || normalize(p) !== p || p === '/'))
      fail('invalid Thread root mapping')
    const key = JSON.stringify([root.ownerId, root.threadId])
    if (mappings.has(key) || oldRoots.has(root.oldRoot) || newRoots.has(root.newRoot)) fail('duplicate or aliased Thread root mapping')
    mappings.set(key, root)
    oldRoots.add(root.oldRoot)
    newRoots.add(root.newRoot)
  }
  function forThread(key: string) {
    const root = mappings.get(key)
    if (!root) fail('orphan or unknown owner/Thread checkpoint key')
    function path(value: unknown): string {
      if (typeof value !== 'string' || !isAbsolute(value) || value.split('/').includes('..') || normalize(value) !== root!.oldRoot)
        fail('machine root does not match owner/Thread inventory')
      return root!.newRoot
    }
    function state(value: unknown): unknown {
      if (!record(value)) fail('malformed machine state')
      if (own(value, 'ownerId') && value.ownerId !== root!.ownerId) fail('machine state owner mismatch')
      if (own(value, 'threadId') && value.threadId !== root!.threadId) fail('machine state Thread mismatch')
      observe?.(root!, '__retained_state__', value)
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, channel(k, v)]))
    }
    function send(value: unknown): unknown {
      if (Array.isArray(value)) return value.map(send)
      if (!record(value) || typeof value.node !== 'string' || !record(value.args) || !own(value.args, 'state'))
        fail('unrecognized Send task payload')
      const { state: taskState, ...args } = value.args
      if (containsOldRoot(args, roots)) fail('unclassified path in Send arguments')
      return { ...value, args: { ...args, state: state(taskState) } }
    }
    function channel(name: string, value: unknown): unknown {
      observe?.(root!, name, value)
      if (name === 'storyRoot') return path(value)
      if (name === 'turn') return value === null ? value : state(value)
      // The pinned StateGraph writes the initial graph input to __start__
      // before the turn channel exists (including the earliest checkpoints).
      if (name === '__start__') return state(value)
      if (name === tasks) return send(value)
      if (!historicalChannels.has(name) && name !== '__interrupt__' && containsOldRoot(value, roots))
        fail('unclassified legacy path in channel ' + name)
      return value
    }
    function checkpoint(value: unknown): unknown {
      if (!record(value) || ![1, 2, 3, 4].includes(value.v as number)) fail('unknown checkpoint version')
      if (!own(value, 'channel_values')) return value // Postgres stores channels separately
      if (!record(value.channel_values)) fail('malformed channel values')
      return { ...value, channel_values: state(value.channel_values) }
    }
    function metadata(value: unknown): unknown {
      if (!record(value)) fail('malformed checkpoint metadata')
      for (const [name, field] of Object.entries(value)) {
        // The authored objective is historical text, not execution authority.
        // Do not infer that arbitrary nested metadata is prose just because
        // its field name matches a GraphState channel.
        if (containsOldRoot(name, roots)) fail('unclassified legacy path in checkpoint metadata key')
        if (name === 'objective' && typeof field === 'string') continue
        if (containsOldRoot(field, roots))
          fail('unclassified legacy path in checkpoint metadata field ' + name)
      }
      return value
    }
    return { checkpoint, channel, metadata }
  }
  return forThread
}

async function rewritten(serde: Serde, type: string, bytes: Buffer, transform: (value: unknown) => unknown) {
  const before = await serde.loadsTyped(type, bytes)
  const after = transform(before)
  if (isDeepStrictEqual(before, after)) return null
  const [newType, dumped] = await serde.dumpsTyped(after)
  if (newType !== type || !isDeepStrictEqual(await serde.loadsTyped(newType, dumped), after))
    fail('serializer type or semantic roundtrip changed')
  return Buffer.from(dumped)
}

const receiptColumns = '(singleton integer not null primary key check (singleton = 1), generation_id text not null, manifest_sha256 text not null, schema_version text not null, created_at text not null)'
function receiptValues(generation: StorageGeneration, createdAt: string) {
  if (!generation.generationId || !/^[a-f0-9]{64}$/.test(generation.manifestSha256) ||
      generation.schemaVersion !== '0005_repository_catalog' || !Number.isFinite(Date.parse(createdAt)))
    fail('invalid generation receipt')
  return [generation.generationId, generation.manifestSha256, generation.schemaVersion, createdAt]
}
function config(row: RowKey) {
  return { configurable: { thread_id: row.thread_id, checkpoint_ns: row.checkpoint_ns, checkpoint_id: row.checkpoint_id } }
}
function assertParents(rows: readonly (RowKey & { parent_checkpoint_id: string | null })[]) {
  const key = (r: RowKey, checkpointId = r.checkpoint_id) => JSON.stringify([r.thread_id, r.checkpoint_ns, checkpointId])
  const parents = new Map(rows.map(row => [key(row), row.parent_checkpoint_id === null ? null : key(row, row.parent_checkpoint_id)]))
  const checked = new Set<string>()
  for (const row of rows) {
    let current: string | null = key(row)
    const visited = new Set<string>()
    while (current !== null && !checked.has(current)) {
      if (visited.has(current)) fail('cyclic checkpoint ancestry')
      visited.add(current)
      const parent = parents.get(current)
      if (parent === undefined) fail('unresolved checkpoint parent')
      current = parent
    }
    for (const id of visited) checked.add(id)
  }
}
type Tuple = NonNullable<Awaited<ReturnType<Saver['getTuple']>>>
function expectedTuple(tuple: Tuple, transform: ReturnType<ReturnType<typeof transformer>>) {
  return {
    ...tuple,
    checkpoint: transform.checkpoint(tuple.checkpoint),
    metadata: transform.metadata(tuple.metadata),
    pendingWrites: tuple.pendingWrites?.map(([task, channel, value]) => [task, channel, transform.channel(channel, value)]),
  }
}
async function tuple(saver: Saver, row: RowKey): Promise<Tuple> {
  const result = await saver.getTuple(config(row))
  if (!result || result.checkpoint.id !== row.checkpoint_id) fail('missing or mismatched checkpoint tuple')
  return result
}

/** Run only on a quiesced disposable staging DB; all physical rows and the
 * receipt are updated in one transaction. No graph updateState/put calls. */
export async function convertSqliteCheckpoints(db: Database.Database, roots: readonly ThreadRootMapping[], generation: StorageGeneration, createdAt: string, observe?: RetainedObserver) {
  const forThread = transformer(roots, observe)
  const saver = new SqliteSaver(db)
  const receipt = receiptValues(generation, createdAt)
  if (!db.prepare("select name from pragma_table_info('writes') where name = 'task_path'").get())
    fail('unknown SQLite saver schema')
  db.exec('BEGIN EXCLUSIVE')
  try {
    const checkpoints = db.prepare('select * from checkpoints order by thread_id, checkpoint_ns, checkpoint_id').all() as CheckpointRow[]
    assertParents(checkpoints)
    const writes = db.prepare('select * from writes order by thread_id, checkpoint_ns, checkpoint_id, task_id, idx').all() as WriteRow[]
    const expected = []
    for (const row of checkpoints) {
      const transform = forThread(row.thread_id)
      expected.push(expectedTuple(await tuple(saver, row), transform))
    }
    const updateCheckpoint = db.prepare('update checkpoints set checkpoint = ? where thread_id = ? and checkpoint_ns = ? and checkpoint_id = ?')
    const updateWrite = db.prepare('update writes set value = ? where thread_id = ? and checkpoint_ns = ? and checkpoint_id = ? and task_id = ? and idx = ?')
    for (const row of checkpoints) {
      const bytes = await rewritten(saver.serde, row.type, row.checkpoint, forThread(row.thread_id).checkpoint)
      if (bytes) updateCheckpoint.run(bytes, row.thread_id, row.checkpoint_ns, row.checkpoint_id)
    }
    for (const row of writes) {
      const bytes = await rewritten(saver.serde, row.type, row.value, v => forThread(row.thread_id).channel(row.channel, v))
      if (bytes) updateWrite.run(bytes, row.thread_id, row.checkpoint_ns, row.checkpoint_id, row.task_id, row.idx)
    }
    maintenanceBoundary('checkpoint:rewritten')
    for (const [i, row] of checkpoints.entries()) {
      if (!isDeepStrictEqual(await tuple(saver, row), expected[i])) fail('public saver tuple changed beyond approved roots')
    }
    db.exec('create table studio_storage_generation ' + receiptColumns)
    db.prepare('insert into studio_storage_generation values (1, ?, ?, ?, ?)').run(...receipt)
    maintenanceBoundary('checkpoint:before-commit')
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

/** Postgres uses one physical blob per channel/version, shared across tuples.
 * The supplied pool must target an isolated staging database, not production. */
export async function convertPostgresCheckpoints(pool: Pool, roots: readonly ThreadRootMapping[], generation: StorageGeneration, createdAt: string, observe?: RetainedObserver) {
  const forThread = transformer(roots, observe)
  const receipt = receiptValues(generation, createdAt)
  const client = await pool.connect()
  // The pinned saver reads with pool.query. Bind public tuple reads to the
  // same session/transaction, including pools with a single connection.
  const transactionPool = { query: client.query.bind(client) } as unknown as Pool
  const saver = new PostgresSaver(transactionPool, undefined, { schema: 'studio_checkpoints' })
  const schema = 'studio_checkpoints.'
  try {
    await client.query('BEGIN')
    await client.query('lock table ' + schema + 'checkpoints, ' + schema + 'checkpoint_blobs, ' + schema + 'checkpoint_writes in share row exclusive mode')
    const versions = await client.query('select v from ' + schema + 'checkpoint_migrations order by v')
    if (versions.rows.map(r => r.v).join(',') !== '0,1,2,3,4,5') fail('unknown Postgres saver schema')
    const { rows: checkpoints } = await client.query<RowKey & { checkpoint: unknown; parent_checkpoint_id: string | null }>('select * from ' + schema + 'checkpoints order by thread_id, checkpoint_ns, checkpoint_id')
    assertParents(checkpoints)
    const expected = []
    for (const row of checkpoints) {
      const transform = forThread(row.thread_id)
      expected.push(expectedTuple(await tuple(saver, row), transform))
      const changed = transform.checkpoint(row.checkpoint)
      if (!isDeepStrictEqual(changed, row.checkpoint))
        await client.query('update ' + schema + 'checkpoints set checkpoint = $1 where thread_id = $2 and checkpoint_ns = $3 and checkpoint_id = $4',
          [JSON.stringify(changed), row.thread_id, row.checkpoint_ns, row.checkpoint_id])
    }
    const { rows: blobs } = await client.query<{ thread_id: string; checkpoint_ns: string; channel: string; version: string; type: string; blob: Buffer | null }>(
      'select * from ' + schema + 'checkpoint_blobs order by thread_id, checkpoint_ns, channel, version')
    for (const row of blobs) {
      const transform = forThread(row.thread_id)
      if (row.type === 'empty' && row.blob === null) continue
      if (row.blob === null) fail('unexpected null channel blob')
      const bytes = await rewritten(saver.serde, row.type, row.blob, v => transform.channel(row.channel, v))
      if (bytes) await client.query('update ' + schema + 'checkpoint_blobs set blob = $1 where thread_id = $2 and checkpoint_ns = $3 and channel = $4 and version = $5',
        [bytes, row.thread_id, row.checkpoint_ns, row.channel, row.version])
    }
    const { rows: writes } = await client.query<Omit<WriteRow, 'value'> & { blob: Buffer }>(
      'select * from ' + schema + 'checkpoint_writes order by thread_id, checkpoint_ns, checkpoint_id, task_id, idx')
    for (const row of writes) {
      const bytes = await rewritten(saver.serde, row.type, row.blob, v => forThread(row.thread_id).channel(row.channel, v))
      if (bytes) await client.query('update ' + schema + 'checkpoint_writes set blob = $1 where thread_id = $2 and checkpoint_ns = $3 and checkpoint_id = $4 and task_id = $5 and idx = $6',
        [bytes, row.thread_id, row.checkpoint_ns, row.checkpoint_id, row.task_id, row.idx])
    }
    maintenanceBoundary('checkpoint:rewritten')
    for (const [i, row] of checkpoints.entries()) {
      if (!isDeepStrictEqual(await tuple(saver, row), expected[i])) fail('public saver tuple changed beyond approved roots')
    }
    await client.query('create table ' + schema + 'studio_storage_generation ' + receiptColumns)
    await client.query('insert into ' + schema + 'studio_storage_generation values (1, $1, $2, $3, $4)', receipt)
    maintenanceBoundary('checkpoint:before-commit')
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally { client.release() }
}
