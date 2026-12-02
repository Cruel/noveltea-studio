import { activitySnapshotSchema, activityUpdateSchema, applyActivityUpdate, type ActivityMap } from './thread-activity'

export type ActivityConnectionState = { threads: ActivityMap; connection: 'connecting' | 'live' | 'reconnecting' }
export const emptyActivityState: ActivityConnectionState = { threads: new Map(), connection: 'connecting' }

type Stream = Pick<EventSource, 'close' | 'onerror'> & {
  addEventListener(type: string, listener: (event: Event) => void): void
}

/** One connection per authenticated browser owner. EventSource reconnects with
 * a new sparse snapshot; deltas are applied in order on that same stream. */
export function createActivityConnection(open: () => Stream, invalidateDashboard: () => void) {
  let state = emptyActivityState
  let source: Stream | undefined
  let disconnectTimer: ReturnType<typeof setTimeout> | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  const listeners = new Set<() => void>()
  function publish(next: ActivityConnectionState) {
    state = next
    for (const notify of listeners) notify()
  }
  function close() {
    clearTimeout(disconnectTimer); clearTimeout(retryTimer)
    disconnectTimer = retryTimer = undefined
    source?.close(); source = undefined
    state = emptyActivityState
  }
  function connect() {
    if (source) return
    const stream = open()
    source = stream
    let initialized = false
    function reconnect() {
      if (source !== stream) return
      initialized = false
      publish({ ...state, connection: 'reconnecting' })
    }
    function invalidFrame() {
      reconnect()
      stream.close(); source = undefined
      retryTimer = setTimeout(() => { if (listeners.size) connect() }, 1000)
    }
    function decode(event: Event) {
      try { return JSON.parse((event as MessageEvent<string>).data) } catch { return undefined }
    }
    stream.addEventListener('ready', () => {
      if (source !== stream) return
      initialized = false
      invalidateDashboard()
    })
    stream.addEventListener('changed', () => { if (source === stream) invalidateDashboard() })
    stream.addEventListener('activity_snapshot', event => {
      if (source !== stream) return
      const result = activitySnapshotSchema.safeParse(decode(event))
      if (!result.success) { invalidFrame(); return }
      initialized = true
      publish({ threads: new Map(result.data.threads.map(thread => [thread.threadId, thread])), connection: 'live' })
    })
    stream.addEventListener('activity_update', event => {
      if (source !== stream || !initialized) return
      const result = activityUpdateSchema.safeParse(decode(event))
      if (!result.success) { invalidFrame(); return }
      const threads = applyActivityUpdate(state.threads, result.data)
      if (threads !== state.threads) publish({ ...state, threads })
    })
    stream.onerror = reconnect
  }
  return {
    getSnapshot: () => state,
    subscribe(notify: () => void) {
      clearTimeout(disconnectTimer)
      listeners.add(notify)
      connect()
      return () => {
        listeners.delete(notify)
        // StudioShell may remount between routes. Retain the stream across
        // that synchronous navigation boundary, not across a new owner.
        if (!listeners.size) disconnectTimer = setTimeout(close, 250)
      }
    },
    close,
  }
}
