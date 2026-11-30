/** A single owner-scoped invalidation stream, not per-Thread snapshots.
 * Reconnects trigger a fresh bounded read; no history, replay or polling. */
export function dashboardEventResponse(subscribe: (listener: () => void) => () => void, signal: AbortSignal) {
  const encoder = new TextEncoder()
  let cleanup = () => {}
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false
      let stop = () => {}
      let timer: ReturnType<typeof setInterval> | undefined
      cleanup = () => {
        if (closed) return
        closed = true
        clearInterval(timer)
        signal.removeEventListener('abort', cleanup)
        stop()
        try { controller.close() } catch {}
      }
      function frame(name: string) {
        if (closed) return
        if ((controller.desiredSize ?? 0) < -16) { cleanup(); return }
        try { controller.enqueue(encoder.encode('event: ' + name + '\ndata: null\n\n')) }
        catch { cleanup() }
      }
      stop = subscribe(() => frame('changed'))
      frame('ready')
      if (closed) { stop(); return }
      timer = setInterval(() => frame('heartbeat'), 15_000)
      signal.addEventListener('abort', cleanup, { once: true })
      if (signal.aborted) cleanup()
    },
    cancel() { cleanup() },
  })
  return new Response(body, { headers: {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
  } })
}
