import { z } from 'zod'
import type { ThreadKey, ResumeTurnInput } from '@noveltea/engine'
import type { ServiceEvent, ThreadView, TurnService } from './turn-service'

/** Subscribe before reading the snapshot so no event can fall into a reconnect gap.
 * Events are transient; clients replace durable state with inspection, not replay deltas.
 */
export async function threadEventResponse(service: TurnService, key: ThreadKey, signal: AbortSignal) {
  const encoder = new TextEncoder()
  let send: ((event: ServiceEvent) => void) | undefined
  let changed = false
  const unsubscribe = await service.subscribeEvents(key, event => {
    if (send) send(event)
    else changed = true
  })
  let disconnected = false
  const abortBeforeSnapshot = () => { disconnected = true; unsubscribe() }
  signal.addEventListener('abort', abortBeforeSnapshot, { once: true })
  if (signal.aborted) abortBeforeSnapshot()
  let snapshot: ThreadView | undefined
  try {
    signal.throwIfAborted()
    // Inspect against a quiet event boundary. An event overlapping inspection
    // can already be reflected in its result (notably a new Turn or a review
    // round), so replaying that event after the snapshot is not generally safe.
    for (let attempt = 0; attempt < 4; attempt++) {
      changed = false
      snapshot = await service.inspectThread(key)
      signal.throwIfAborted()
      if (!changed) break
    }
    if (changed) {
      // No consistent initial boundary yet. Let the client catch up and retry
      // rather than sending a potentially regressive or truncated replay.
      unsubscribe()
      return new Response('Thread changed during inspection', { status: 503, headers: { 'Cache-Control': 'no-store' } })
    }
  } catch (error) {
    if (!disconnected) unsubscribe()
    throw error
  } finally { signal.removeEventListener('abort', abortBeforeSnapshot) }
  let cleanup = () => unsubscribe()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false
      let timer: ReturnType<typeof setInterval> | undefined
      cleanup = () => {
        if (closed) return
        closed = true
        clearInterval(timer)
        signal.removeEventListener('abort', cleanup)
        unsubscribe()
        try { controller.close() } catch {}
      }
      const write = (value: string) => {
        if (closed) return
        // A stalled consumer should reconnect and inspect, not retain an unbounded timeline.
        if ((controller.desiredSize ?? 0) < -512) { cleanup(); return }
        try { controller.enqueue(encoder.encode(value)) } catch { cleanup() }
      }
      const frame = (name: string, data: unknown) => write('event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n')
      frame('snapshot', snapshot)
      send = event => frame('progress', event)
      if (!closed) {
        timer = setInterval(() => frame('heartbeat', null), 15_000)
        signal.addEventListener('abort', cleanup, { once: true })
        if (signal.aborted) cleanup()
      }
    },
    cancel() { cleanup() },
  })
  return new Response(body, { headers: {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
  } })
}

const startInput = z.strictObject({
  objective: z.string().trim().min(1).max(100_000), mode: z.enum(['collaborative', 'autonomous']),
})

const controlInput = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('steer'), message: z.string().trim().min(1).max(100_000) }),
  z.strictObject({ action: z.literal('pause') }),
  z.strictObject({ action: z.literal('cancel') }),
  z.strictObject({ action: z.literal('fork'), title: z.string().trim().min(1).max(200), checkpointId: z.string().min(1) }),
])
const turnInput = z.union([startInput, controlInput])

export async function threadTurnResponse(service: TurnService, key: ThreadKey, request: Request) {
  if (request.method === 'GET') {
    const checkpointId = new URL(request.url).searchParams.get('stagedDiff')
    if (checkpointId) {
      try { return Response.json(await service.inspectStagedDiff(key, checkpointId), { headers: { 'Cache-Control': 'no-store' } }) }
      catch (error) { if (error instanceof Response) return error; return new Response(error instanceof Error ? error.message : 'Could not inspect staged draft', { status: 409 }) }
    }
    return Response.json(await service.inspectThread(key, new URL(request.url).searchParams.get('history') === '1'), { headers: { 'Cache-Control': 'no-store' } })
  }
  if (request.method === 'PATCH') {
    const parsed = z.strictObject({ checkpointId: z.string().min(1), response: z.unknown().optional(), rewind: z.boolean().optional() }).safeParse(await request.json().catch(() => null))
    if (!parsed.success) return new Response('Invalid author response', { status: 400 })
    try {
      await service.resumeTurn({ ...key, checkpointId: parsed.data.checkpointId, rewind: parsed.data.rewind, response: parsed.data.response as ResumeTurnInput['response'] })
      return new Response(null, { status: 202 })
    } catch (error) { if (error instanceof Response) return error; return new Response(error instanceof Error ? error.message : 'Could not resume Turn', { status: 409 }) }
  }
  const parsed = turnInput.safeParse(await request.json().catch(() => null))
  if (!parsed.success) return new Response('Invalid Turn request', { status: 400 })
  try {
    const input = parsed.data
    if (!('action' in input)) await service.startTurn({ ...key, ...input })
    else switch (input.action) {
      case 'fork': return Response.json(await service.forkThread({ ...key, title: input.title, checkpointId: input.checkpointId }), { status: 201 })
      case 'steer': await service.queueSteering({ ...key, message: input.message }); break
      case 'pause': if (!await service.requestPause(key)) throw new Error('No active Turn to pause'); break
      case 'cancel': if (!await service.cancelTurn(key)) throw new Error('No Turn to cancel'); break
    }
    return new Response(null, { status: 202 })
  } catch (error) {
    if (error instanceof Response) return error
    return new Response(error instanceof Error ? error.message : 'Turn request failed', { status: 409 })
  }
}
