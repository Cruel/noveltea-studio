import type { ServiceEvent, ThreadView } from './turn-service'

export type ThreadEventHandlers = {
  onSnapshot?: (view: ThreadView) => void
  onProgress?: (event: ServiceEvent) => void
  onError?: () => void
}

type SharedChannel = {
  source: EventSource
  listeners: Set<ThreadEventHandlers>
  lastSnapshot?: ThreadView
}

const channels = new Map<string, SharedChannel>()

/** Share one EventSource per Thread across Chat, Inspector, and future Graph tabs. */
export function subscribeThreadEvents(threadId: string, handlers: ThreadEventHandlers): () => void {
  let channel = channels.get(threadId)
  if (!channel) {
    const source = new EventSource('/api/threads/' + encodeURIComponent(threadId) + '/events')
    const created: SharedChannel = { source, listeners: new Set() }
    source.addEventListener('snapshot', (event: MessageEvent<string>) => {
      const view = JSON.parse(event.data) as ThreadView
      created.lastSnapshot = view
      for (const listener of [...created.listeners]) listener.onSnapshot?.(view)
    })
    source.addEventListener('progress', (event: MessageEvent<string>) => {
      const data = JSON.parse(event.data) as ServiceEvent
      if (data.threadId !== threadId) return
      for (const listener of [...created.listeners]) listener.onProgress?.(data)
    })
    source.onerror = () => {
      for (const listener of [...created.listeners]) listener.onError?.()
    }
    channels.set(threadId, created)
    channel = created
  }

  channel.listeners.add(handlers)
  if (channel.lastSnapshot) handlers.onSnapshot?.(channel.lastSnapshot)

  return () => {
    channel.listeners.delete(handlers)
    if (!channel.listeners.size) {
      channel.source.close()
      if (channels.get(threadId) === channel) channels.delete(threadId)
    }
  }
}
