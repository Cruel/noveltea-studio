import { applyActivityUpdate, type ThreadActivity, type ActivityMap, type ActivityUpdate } from './thread-activity'

type ActivitySource = {
  subscribe: (listener: (threadId?: string) => void) => () => void
  snapshot: () => Promise<ThreadActivity[]>
  lookup: (threadId: string) => Promise<ThreadActivity | null>
}

/** Subscribe before reading the sparse snapshot. Coalesce affected Thread IDs
 * while that read is pending and send only changed entries thereafter. An SSE
 * reconnect starts from a new snapshot, so no unbounded event log is needed. */
export function dashboardEventResponse(source: ActivitySource, signal: AbortSignal) {
  const encoder = new TextEncoder()
  let cleanup = () => {}
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false
      let stop = () => {}
      let timer: ReturnType<typeof setInterval> | undefined
      let initialized = false
      let draining = false
      let current: ActivityMap = new Map()
      const dirty = new Set<string>()
      cleanup = () => {
        if (closed) return
        closed = true
        clearInterval(timer)
        signal.removeEventListener('abort', cleanup)
        stop(); dirty.clear()
        try { controller.close() } catch {}
      }
      function frame(name: string, data: unknown = null) {
        if (closed) return
        if ((controller.desiredSize ?? 0) < -16) { cleanup(); return }
        try { controller.enqueue(encoder.encode('event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n')) }
        catch { cleanup() }
      }
      async function drain() {
        if (closed || draining || !initialized) return
        draining = true
        try {
          while (!closed && dirty.size) {
            const threadId = dirty.values().next().value!
            dirty.delete(threadId)
            const thread = await source.lookup(threadId)
            // A newer notification arrived while reading. Don't publish the
            // potentially stale result; the next iteration rereads that ID.
            if (closed || dirty.has(threadId)) continue
            const update: ActivityUpdate = thread ? { kind: 'upsert', thread } : { kind: 'remove', threadId }
            const next = applyActivityUpdate(current, update)
            if (next !== current) { current = next; frame('activity_update', update) }
          }
        } catch { cleanup() }
        finally { draining = false }
      }
      stop = source.subscribe(threadId => {
        frame('changed') // Existing Dashboard summary invalidation.
        if (threadId !== undefined) {
          dirty.add(threadId)
          if (dirty.size > 1024) { cleanup(); return }
          void drain()
        }
      })
      frame('ready')
      if (closed) { stop(); return }
      timer = setInterval(() => frame('heartbeat'), 15_000)
      signal.addEventListener('abort', cleanup, { once: true })
      if (signal.aborted) { cleanup(); return }
      void (async () => {
        const threads = await source.snapshot()
        if (closed) return
        current = new Map(threads.map(thread => [thread.threadId, thread]))
        frame('activity_snapshot', { threads })
        initialized = true
        await drain()
      })().catch(cleanup)
    },
    cancel() { cleanup() },
  })
  return new Response(body, { headers: {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
  } })
}
