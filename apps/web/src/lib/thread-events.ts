import type { ServiceEvent, ThreadView } from './turn-service'
import { getThreadView } from './turn-client'
import type { TraceVersion } from './turn-trace'

export type ConnectionState = 'connecting' | 'live' | 'reconnecting' | 'unauthorized'
export type ThreadEventHandlers = {
  onSnapshot?: (view: ThreadView, needsRefresh?: boolean) => void
  onProgress?: (event: ServiceEvent) => void
  onConnection?: (state: ConnectionState) => void
}

type SharedChannel = {
  listeners: Set<ThreadEventHandlers>
  state: ConnectionState
  lastSnapshot?: ThreadView
  durableVersion?: TraceVersion
  needsRefresh?: boolean
  close: () => void
}

const channels = new Map<string, SharedChannel>()
/** The execution owner's version is authoritative for overlapping HTTP and SSE.
 * A new worker epoch is accepted only at a new SSE snapshot boundary. */
function isNewerInEpoch(next: TraceVersion, previous: TraceVersion) {
  return next.epoch === previous.epoch && next.sequence > previous.sequence
}
export function viewIsBehind(view: ThreadView, current: ThreadView) {
  return !!current.traceVersion && (!view.traceVersion ||
    view.traceVersion.epoch !== current.traceVersion.epoch ||
    view.traceVersion.sequence < current.traceVersion.sequence)
}
export function applyTraceProgress(view: ThreadView, event: ServiceEvent): ThreadView {
  if (!event.traceVersion) return view
  if (view.traceVersion && !isNewerInEpoch(event.traceVersion, view.traceVersion)) return view
  return { ...view, traceVersion: event.traceVersion,
    // Keep a just-settled segment visible until a durable transcript containing
    // its summary arrives; a start replaces it with a distinct segment.
    activeTrace: event.activeTrace ?? view.activeTrace,
    busy: event.type === 'turn_started' ? true : view.busy }
}
export function reconcileThreadFetch(threadId: string, view: ThreadView): ThreadView {
  const channel = channels.get(threadId)
  if (!channel) return view
  const current = channel.lastSnapshot
  if (channel.state === 'live' && current) {
    const incoming = view.traceVersion
    const durable = channel.durableVersion
    // Reject an older durable inspection or another worker epoch. Transient
    // progress alone must not invalidate freshly fetched messages/inspection.
    if (current.traceVersion && (!incoming || incoming.epoch !== current.traceVersion.epoch)) return current
    if (durable && (!incoming || incoming.epoch !== durable.epoch || incoming.sequence < durable.sequence)) return current
    if (viewIsBehind(view, current)) view = {
      ...view, activeTrace: current.activeTrace, traceVersion: current.traceVersion,
    }
    channel.durableVersion = incoming
  } else channel.durableVersion = view.traceVersion
  channel.lastSnapshot = view
  channel.needsRefresh = false
  return view
}
const STALL_MS = 45_000 // Server sends a visible heartbeat every 15 seconds.
const CATCH_UP_MS = 2500
const MAX_RETRY_MS = 10_000
const MAX_CATCH_UP_MS = 30_000

/** Only durable changes need inspection; transient progress is an in-memory overlay. */
export function threadEventRefreshesView(event: ServiceEvent) {
  return ['turn_started', 'thread_changed', 'steering_changed', 'draft_snapshotted', 'checkpoint_committed',
    'author_prompt_ready', 'turn_settled'].includes(event.type)
}

function createChannel(threadId: string): SharedChannel {
  let stopped = false
  let authFailed = false
  let attempt: AbortController | undefined
  let catchUp: AbortController | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let pollTimer: ReturnType<typeof setTimeout> | undefined
  let stallTimer: ReturnType<typeof setTimeout> | undefined
  let retryMs = 1000
  let pollMs = CATCH_UP_MS
  const channel: SharedChannel = {
    listeners: new Set(), state: 'connecting',
    close() {
      stopped = true
      attempt?.abort()
      stopPolling()
      clearTimeout(retryTimer)
      clearTimeout(stallTimer)
    },
  }
  function state(next: ConnectionState) {
    if (channel.state === next) return
    channel.state = next
    for (const listener of channel.listeners) listener.onConnection?.(next)
  }
  function snapshot(view: ThreadView) {
    channel.lastSnapshot = view
    channel.durableVersion = view.traceVersion
    channel.needsRefresh = false
    for (const listener of channel.listeners) listener.onSnapshot?.(view)
  }
  function stopPolling() {
    clearTimeout(pollTimer)
    pollTimer = undefined
    catchUp?.abort()
    catchUp = undefined
  }
  function unauthorized() {
    authFailed = true
    stopPolling()
    clearTimeout(retryTimer)
    attempt?.abort()
    state('unauthorized')
  }
  async function poll() {
    pollTimer = undefined
    if (stopped || channel.state !== 'reconnecting' || catchUp) return
    const controller = new AbortController()
    catchUp = controller
    const timeout = setTimeout(() => controller.abort(), MAX_RETRY_MS)
    try {
      const view = await getThreadView(threadId, false, controller.signal)
      if (!controller.signal.aborted && channel.state === 'reconnecting') snapshot(view)
    } catch (error) {
      if (!controller.signal.aborted && (error as { status?: number }).status === 401) unauthorized()
    } finally {
      clearTimeout(timeout)
      if (catchUp === controller) {
        catchUp = undefined
        if (!stopped && channel.state === 'reconnecting') {
          pollTimer = setTimeout(poll, pollMs)
          pollMs = Math.min(pollMs * 2, MAX_CATCH_UP_MS)
        }
      }
    }
  }
  function resetStall(controller: AbortController) {
    clearTimeout(stallTimer)
    stallTimer = setTimeout(() => controller.abort(), STALL_MS)
  }
  async function connect() {
    if (stopped || authFailed) return
    const controller = new AbortController()
    attempt = controller
    resetStall(controller)
    try {
      const response = await fetch('/api/threads/' + encodeURIComponent(threadId) + '/events', {
        headers: { Accept: 'text/event-stream' }, cache: 'no-store', signal: controller.signal,
      })
      if (response.status === 401) { unauthorized(); return }
      if (!response.ok || !response.body || !response.headers.get('content-type')?.includes('text/event-stream')) throw new Error('SSE unavailable')
      if (controller.signal.aborted || stopped || authFailed) {
        void response.body.cancel().catch(() => {})
        return
      }
      const reader = response.body.getReader()
      const abortRead = () => { void reader.cancel().catch(() => {}) }
      controller.signal.addEventListener('abort', abortRead, { once: true })
      const decoder = new TextDecoder()
      let pending = ''
      let receivedSnapshot = false
      let streamVersion: ThreadView['traceVersion']
      try {
        while (!controller.signal.aborted && !stopped) {
          const { value, done } = await reader.read()
          if (done) break
          pending += decoder.decode(value, { stream: true })
          // The server uses LF frames. Accept CRLF from proxies as well.
          let boundary: RegExpExecArray | null
          while ((boundary = /\r?\n\r?\n/.exec(pending))) {
            const frame = pending.slice(0, boundary.index)
            pending = pending.slice(boundary.index + boundary[0].length)
            const lines = frame.split(/\r?\n/)
            const name = lines.find(line => line.startsWith('event:'))?.slice(6).trim()
            const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n')
            if (name === 'snapshot') {
              const view = JSON.parse(data) as ThreadView
              receivedSnapshot = true
              streamVersion = view.traceVersion
              retryMs = 1000
              pollMs = CATCH_UP_MS
              stopPolling()
              state('live')
              snapshot(view)
              resetStall(controller)
            } else if (receivedSnapshot && name === 'progress') {
              const event = JSON.parse(data) as ServiceEvent
              if (event.threadId !== threadId) continue
              const previous = channel.lastSnapshot
              if (event.traceVersion && streamVersion && !isNewerInEpoch(event.traceVersion, streamVersion)) continue
              if (event.traceVersion) streamVersion = event.traceVersion
              if (threadEventRefreshesView(event)) {
                // The latest durable event is the minimum acceptable inspection
                // version. A later transient event does not move this floor.
                if (event.traceVersion && (!channel.durableVersion || isNewerInEpoch(event.traceVersion, channel.durableVersion))) {
                  channel.durableVersion = event.traceVersion
                  channel.needsRefresh = true
                } else if (!event.traceVersion) channel.needsRefresh = true
              }
              if (previous) channel.lastSnapshot = applyTraceProgress(previous, event)
              for (const listener of channel.listeners) listener.onProgress?.(event)
              resetStall(controller)
            } else if (receivedSnapshot && name === 'heartbeat') resetStall(controller)
          }
          if (pending.length > 8 * 1024 * 1024) throw new Error('SSE frame too large')
        }
      } finally {
        controller.signal.removeEventListener('abort', abortRead)
        void reader.cancel().catch(() => {})
        reader.releaseLock()
      }
    } catch {
      // Transport errors and watchdog aborts both enter bounded catch-up.
    } finally {
      clearTimeout(stallTimer)
      if (!stopped && !authFailed) {
        state('reconnecting')
        if (!catchUp && !pollTimer) void poll()
        retryTimer = setTimeout(connect, retryMs)
        retryMs = Math.min(retryMs * 2, MAX_RETRY_MS)
      }
    }
  }
  void connect()
  return channel
}

/** One status-aware SSE connection and one fallback poller per Thread. */
export function subscribeThreadEvents(threadId: string, handlers: ThreadEventHandlers): () => void {
  let channel = channels.get(threadId)
  if (!channel) {
    channel = createChannel(threadId)
    channels.set(threadId, channel)
  }
  channel.listeners.add(handlers)
  handlers.onConnection?.(channel.state)
  if (channel.lastSnapshot) handlers.onSnapshot?.(channel.lastSnapshot, channel.needsRefresh)
  return () => {
    channel.listeners.delete(handlers)
    if (!channel.listeners.size) {
      channel.close()
      if (channels.get(threadId) === channel) channels.delete(threadId)
    }
  }
}
