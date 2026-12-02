import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { dashboardEventResponse } from '../src/lib/dashboard-http.server'
import { createActivityConnection } from '../src/lib/activity-connection'
import { storyActivity, type ThreadActivity } from '../src/lib/thread-activity'

const active: ThreadActivity = { threadId: 'a', storyId: 'one', status: 'active' }
const paused: ThreadActivity = { ...active, status: 'paused' }
const other: ThreadActivity = { threadId: 'b', storyId: 'two', status: 'interrupted' }

async function frame(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const { value, done } = await reader.read()
  assert.equal(done, false)
  const match = /^event: (\w+)\ndata: (.+)\n\n$/.exec(new TextDecoder().decode(value))
  assert.ok(match)
  return { name: match[1], data: JSON.parse(match[2]!) }
}

test('activity stream subscribes before its single sparse snapshot and sends only changed Thread deltas', async () => {
  let notify: ((id?: string) => void) | undefined
  let snapshots = 0, lookups: string[] = [], unsubscribed = 0
  let release!: (value: ThreadActivity[]) => void
  const initial = new Promise<ThreadActivity[]>(resolve => { release = resolve })
  const states = new Map([['a', paused], ['b', other]])
  const abort = new AbortController()
  const reader = dashboardEventResponse({
    subscribe(listener) { notify = listener; return () => { unsubscribed++; notify = undefined } },
    snapshot() { snapshots++; assert.ok(notify); return initial },
    async lookup(id) { lookups.push(id); return states.get(id) ?? null },
  }, abort.signal).body!.getReader()
  try {
    assert.deepEqual(await frame(reader), { name: 'ready', data: null })
    // A transition during the initial query must not be lost.
    notify!('a'); notify!('a'); notify!('b')
    release([active])
    let received = []
    while (received.length < 3) { const next = await frame(reader); if (next.name !== 'changed') received.push(next) }
    assert.deepEqual(received, [
      { name: 'activity_snapshot', data: { threads: [active] } },
      { name: 'activity_update', data: { kind: 'upsert', thread: paused } },
      { name: 'activity_update', data: { kind: 'upsert', thread: other } },
    ])
    assert.deepEqual(lookups, ['a', 'b'])
    // Unchanged and generic notifications do not produce a delta.
    notify!('a'); notify!(); await delay(1)
    states.delete('a'); notify!('a')
    let next = await frame(reader)
    while (next.name === 'changed') next = await frame(reader)
    assert.deepEqual(next, { name: 'activity_update', data: { kind: 'remove', threadId: 'a' } })
    assert.equal(snapshots, 1)
    assert.deepEqual(lookups, ['a', 'b', 'a', 'a'])
  } finally { abort.abort(); await reader.cancel() }
  assert.equal(unsubscribed, 1)
})

test('activity stream discards a stale lookup when a newer transition overlaps it', async () => {
  let notify!: (id?: string) => void
  let release!: (value: ThreadActivity | null) => void
  let lookups = 0
  const abort = new AbortController()
  const reader = dashboardEventResponse({
    subscribe(listener) { notify = listener; return () => {} },
    async snapshot() { return [] },
    lookup() { return ++lookups === 1 ? new Promise(resolve => { release = resolve }) : Promise.resolve(paused) },
  }, abort.signal).body!.getReader()
  try {
    await frame(reader); await frame(reader)
    notify('a'); notify('a'); release(active)
    let next = await frame(reader)
    while (next.name === 'changed') next = await frame(reader)
    assert.deepEqual(next, { name: 'activity_update', data: { kind: 'upsert', thread: paused } })
    assert.equal(lookups, 2)
  } finally { abort.abort(); await reader.cancel() }
})

class FakeStream extends EventTarget {
  onerror: EventSource['onerror'] = null
  closed = false
  close() { this.closed = true }
  emit(name: string, data: unknown) { this.dispatchEvent(new MessageEvent(name, { data: JSON.stringify(data) })) }
}

test('owner connection survives navigation and reconnect snapshots replace stale entries', async () => {
  const streams: FakeStream[] = []
  let invalidations = 0
  const connection = createActivityConnection(() => {
    const stream = new FakeStream(); streams.push(stream); return stream
  }, () => invalidations++)
  const stop = connection.subscribe(() => {})
  try {
    const stream = streams[0]!
    stream.emit('ready', null)
    stream.emit('activity_snapshot', { threads: [active, other] })
    assert.equal(connection.getSnapshot().connection, 'live')
    assert.deepEqual([...storyActivity(connection.getSnapshot().threads).keys()], ['one', 'two'])
    stream.emit('activity_update', { kind: 'upsert', thread: { threadId: 'c', storyId: 'one', status: 'paused' } })
    assert.deepEqual(storyActivity(connection.getSnapshot().threads).get('one'), { status: 'paused', counts: { active: 1, paused: 1 } })
    stream.emit('activity_update', { kind: 'remove', threadId: 'a' })
    assert.deepEqual(storyActivity(connection.getSnapshot().threads).get('one'), { status: 'paused', counts: { paused: 1 } })
    stop()
    const stopNext = connection.subscribe(() => {})
    assert.equal(streams.length, 1)
    assert.equal(stream.closed, false)
    stream.onerror?.call(stream as unknown as EventSource, new Event('error'))
    assert.equal(connection.getSnapshot().connection, 'reconnecting')
    stream.emit('activity_update', { kind: 'upsert', thread: active })
    assert.equal(connection.getSnapshot().threads.has('a'), false)
    stream.emit('ready', null)
    stream.emit('activity_snapshot', { threads: [active] })
    assert.deepEqual([...connection.getSnapshot().threads.values()], [active])
    assert.equal(connection.getSnapshot().connection, 'live')
    stream.emit('changed', null)
    assert.equal(invalidations, 3)
    stopNext()
    await delay(300)
    assert.equal(stream.closed, true)
  } finally { connection.close() }
})
