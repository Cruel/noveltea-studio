import assert from 'node:assert/strict'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import { ThreadChat, ThreadChatView, activityFromSnapshot, applyActivityEvent } from '../src/components/thread-chat'
import { subscribeThreadEvents } from '../src/lib/thread-events'
import type { ThreadView } from '../src/lib/turn-service'
const tick = () => new Promise<void>(resolve => setImmediate(resolve))
function testStream(signal?: AbortSignal | null) {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  let closed = false
  const encoder = new TextEncoder()
  const response = new Response(new ReadableStream<Uint8Array>({
    start(value) { controller = value },
    cancel() { closed = true },
  }), { headers: { 'Content-Type': 'text/event-stream' } })
  signal?.addEventListener('abort', () => { if (!closed) { closed = true; try { controller.close() } catch {} } }, { once: true })
  return {
    response, get closed() { return closed },
    emit(type: string, data: unknown) {
      controller.enqueue(encoder.encode('event: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n'))
    },
    end() { if (!closed) { closed = true; controller.close() } },
  }
}

test('subscribeThreadEvents shares one stream and aborts on last unsubscribe', async () => {
  const originalFetch = globalThis.fetch
  let created = 0
  let stream!: ReturnType<typeof testStream>
  globalThis.fetch = async (_url, init) => {
    created++
    stream = testStream(init?.signal)
    return stream.response
  }
  try {
    const seenA: string[] = []
    const seenB: string[] = []
    const unsubA = subscribeThreadEvents('shared-thread', {
      onSnapshot: v => seenA.push('snap:' + v.defaultMode),
      onProgress: e => seenA.push(e.type),
    })
    stream.emit('snapshot', view)
    await tick()
    const unsubB = subscribeThreadEvents('shared-thread', {
      onSnapshot: v => seenB.push('snap:' + v.defaultMode),
      onProgress: e => seenB.push(e.type),
    })
    assert.equal(created, 1)
    assert.deepEqual(seenB, ['snap:collaborative'])
    stream.emit('progress', { ownerId: 'owner', threadId: 'shared-thread', type: 'turn_started', kind: 'start' })
    await tick()
    assert.deepEqual(seenA, ['snap:collaborative', 'turn_started'])
    assert.deepEqual(seenB, ['snap:collaborative', 'turn_started'])
    unsubA()
    assert.equal(stream.closed, false)
    unsubB()
    assert.equal(stream.closed, true)
  } finally { globalThis.fetch = originalFetch }
})

test('SSE disconnect starts one catch-up poller, reconnect stops it, and 401 stops reconnect', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const originalFetch = globalThis.fetch
  let streams = 0, polls = 0
  let stream!: ReturnType<typeof testStream>
  const states: string[] = []
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/events')) {
      if (++streams === 3) return new Response(null, { status: 401 })
      stream = testStream(init?.signal)
      return stream.response
    }
    polls++
    return Response.json(view)
  }
  const unsub = subscribeThreadEvents('reconnect', { onConnection: state => states.push(state) })
  const second = subscribeThreadEvents('reconnect', {})
  try {
    stream.emit('snapshot', view)
    await tick()
    t.mock.timers.tick(3000)
    await tick()
    assert.equal(polls, 0)
    stream.end()
    await tick()
    assert.equal(polls, 1)
    assert.equal(states.at(-1), 'reconnecting')
    t.mock.timers.tick(1000)
    await tick()
    stream.emit('snapshot', view)
    await tick()
    assert.equal(states.at(-1), 'live')
    t.mock.timers.tick(3000)
    await tick()
    assert.equal(polls, 1)
    // No heartbeat or progress for the watchdog period.
    t.mock.timers.tick(45000)
    await tick()
    assert.equal(states.at(-1), 'reconnecting')
    assert.equal(polls, 2)
    t.mock.timers.tick(1000)
    await tick()
    assert.equal(states.at(-1), 'unauthorized')
    t.mock.timers.tick(60000)
    await tick()
    assert.equal(streams, 3)
    assert.equal(polls, 2)
  } finally { unsub(); second(); globalThis.fetch = originalFetch; t.mock.timers.reset() }
})

const key = { ownerId: 'owner', threadId: 'thread' }
const usage = { calls: 3, tokens: 21, costUsd: 0.03, elapsedMs: 42 }
const view: ThreadView = {
  busy: true, defaultMode: 'collaborative',
  messages: [{ ...key, id: '1', kind: 'author_prompt', body: 'Fix typo', createdAt: '2026-01-01T00:00:00Z', commitSha: null, payloadJson: null }],
  inspection: {
    ...key, status: 'active', storyRoot: '/story', branchRef: 'refs/heads/thread', objective: 'Fix typo', mode: 'collaborative',
    checkpointId: 'one', next: ['author_unit'], commitSha: 'base', draftSha: null, plan: [],
    activeUnits: [{ draftStep: 'step', objective: 'Fix typo', skills: [] }], activeNodes: ['author_unit'],
    pendingAuthorPrompt: null, reviewerFeedback: [], reviewRound: 1, validationFeedback: null,
    usage, budget: {}, cancelled: false, rescueRef: null, pauseRequested: false, pendingSteering: [], checkpoints: [],
  },
}
const noop = () => {}
test('Thread chat renders durable messages and reconnect activity without duplication', () => {
  const activity = activityFromSnapshot(view)
  const changed = applyActivityEvent(activity, { ...key, type: 'review_completed', reviewRound: 2, feedback: [] })
  assert.equal(applyActivityEvent(changed, { ...key, type: 'review_completed', reviewRound: 2, feedback: [] }).reviewRound, 2)
  const live = applyActivityEvent(changed, { ...key, type: 'node_started', node: 'independent_review', lens: 'continuity' })
  const html = renderToStaticMarkup(<ThreadChatView view={view} activity={live} mode="autonomous"
    setMode={noop} prompt="" setPrompt={noop} submit={noop} pending={false} connection="Live" control={noop} />)
  assert.match(html, /Turn running/)
  assert.match(html, /Work unit: Fix typo/)
  assert.match(html, /independent review · continuity/)
  assert.match(html, /Review round 2/)
  assert.match(html, /21 tokens/)
  assert.equal((html.match(/<article>/g) ?? []).length, 1)
  const settled = { ...view, busy: false, inspection: { ...view.inspection!, status: 'completed' as const, activeNodes: [] } }
  const refreshed = renderToStaticMarkup(<ThreadChatView view={settled} activity={activityFromSnapshot(settled)} mode="collaborative"
    setMode={noop} prompt="Next" setPrompt={noop} submit={noop} pending={false} connection="Live" control={noop} />)
  assert.doesNotMatch(refreshed, /Turn running/)
  assert.match(refreshed, /Author prompt/)
  assert.equal((refreshed.match(/<article>/g) ?? []).length, 1)
})


test('composer submits both modes and reconnect replaces, rather than appends, the active view', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost' })
  const originalFetch = globalThis.fetch
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node, MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  })
  const { render, cleanup, screen, waitFor, act } = await import('@testing-library/react')
  const { default: userEvent } = await import('@testing-library/user-event')
  let snapshot: ThreadView = { ...view, inspection: null, busy: false, messages: [] }
  let stream!: ReturnType<typeof testStream>
  let gets = 0
  const posted: unknown[] = []
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith('/events')) {
      stream = testStream(init?.signal)
      stream.emit('snapshot', snapshot)
      return stream.response
    }
    if (init?.method === 'POST' || init?.method === 'PATCH') {
      posted.push(JSON.parse(String(init.body)))
      const request = posted.at(-1) as { objective?: string; action?: string; message?: string }
      if (request.action === 'steer') {
        snapshot = { ...snapshot, messages: [...snapshot.messages, {
          ...view.messages[0]!, id: 'steering', kind: 'steering', body: request.message!, payloadJson: JSON.stringify({ status: 'pending' }),
        }] }
      } else if (request.action === 'pause') {
        snapshot = { ...snapshot, inspection: { ...snapshot.inspection!, pauseRequested: true } }
      } else if (request.action === 'cancel') {
        snapshot = { ...snapshot, busy: false, inspection: { ...snapshot.inspection!, status: 'cancelled', cancelled: true, pauseRequested: false },
          messages: [...snapshot.messages, { ...view.messages[0]!, id: 'cancelled', kind: 'turn_summary', body: 'Turn cancelled',
            commitSha: 'base', payloadJson: JSON.stringify({ status: 'cancelled', rescueRef: 'refs/noveltea/rescue/thread/draft' }) }] }
      } else if (request.objective) {
        snapshot = { ...snapshot, messages: [...snapshot.messages, { ...view.messages[0]!, id: String(posted.length), body: request.objective }] }
      }
      return new Response(null, { status: 202 })
    }
    gets++
    return Response.json(snapshot)
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  try {
    const user = userEvent.setup()
    render(<QueryClientProvider client={client}><ThreadChat threadId={key.threadId} /></QueryClientProvider>)
    await waitFor(() => assert.equal((screen.getByLabelText('Author prompt') as HTMLTextAreaElement).disabled, false))
    await user.type(screen.getByLabelText('Author prompt'), 'Collaborative work')
    await user.click(screen.getByRole('button', { name: 'Send' }))
    await screen.findByText('Collaborative work')
    await user.selectOptions(screen.getByLabelText('Creative mode'), 'autonomous')
    await user.type(screen.getByLabelText('Author prompt'), 'Autonomous work')
    await user.click(screen.getByRole('button', { name: 'Send' }))
    await screen.findByText('Autonomous work')
    assert.deepEqual(posted, [
      { objective: 'Collaborative work', mode: 'collaborative' },
      { objective: 'Autonomous work', mode: 'autonomous' },
    ])
    snapshot = { ...view, messages: snapshot.messages }
    const emit = (type: string, data: unknown) => stream.emit(type, data)
    await act(async () => { emit('snapshot', snapshot); emit('snapshot', snapshot) })
    await screen.findByText('Turn running')
    assert.equal(screen.getAllByText('Autonomous work').length, 1)
    const beforeProgress = gets
    const cumulative = { calls: 5, tokens: 42, costUsd: 0.05, elapsedMs: 50 }
    await act(async () => { emit('progress', { ...key, type: 'usage_updated', total: cumulative, delta: usage }); emit('progress', { ...key, type: 'usage_updated', total: cumulative, delta: usage }) })
    await screen.findByText(/42 tokens/)
    assert.equal(gets, beforeProgress)
    const validation = { diagnostics: [{ code: 'missing-field', message: 'Motivation is missing', path: 'characters/mara.md' }], protectionUnverified: false, milestoneReadiness: null }
    const review = { verdict: 'revise', summary: 'Clarify motivation', blockers: ['Explain the stakes'], suggestions: ['Tighten prose'] } as const
    snapshot = { ...snapshot, inspection: { ...snapshot.inspection!, validationFeedback: validation } }
    await act(async () => { emit('progress', { ...key, type: 'validation_completed', feedback: validation, needsRepair: true }) })
    await screen.findByText('Native validation: Needs repair')
    await screen.findByText(/Motivation is missing/)
    const lens = { verdict: 'pass', summary: 'Continuity holds', blockers: [], suggestions: [] } as const
    snapshot = { ...snapshot, inspection: { ...snapshot.inspection!, reviewLensFeedback: { continuity: { ...lens, blockers: [], suggestions: [] } } } }
    await act(async () => { emit('progress', { ...key, type: 'review_lens_completed', lens: 'continuity', feedback: lens }) })
    await screen.findByText('Editorial continuity: Pass')
    await act(async () => { emit('snapshot', snapshot) })
    await screen.findByText('Editorial continuity: Pass')
    const feedback = [{ ...review, blockers: [...review.blockers], suggestions: [...review.suggestions] }]
    snapshot = { ...snapshot, inspection: { ...snapshot.inspection!, reviewRound: 2, reviewerFeedback: feedback, reviewLensFeedback: {} } }
    await act(async () => { emit('progress', { ...key, type: 'review_completed', reviewRound: 2, feedback }) })
    await screen.findByText('Review round 2')
    await screen.findByText('Editorial review: Revise')
    await screen.findByText('Blocker: Explain the stakes')
    await act(async () => { emit('snapshot', snapshot); emit('snapshot', snapshot) })
    assert.equal(screen.getAllByText('Editorial review: Revise').length, 1)
    assert.equal(screen.getAllByText('Native validation: Needs repair').length, 1)
    const passedValidation = { ...validation, diagnostics: [] }
    snapshot = { ...snapshot, inspection: { ...snapshot.inspection!, validationFeedback: passedValidation } }
    await act(async () => { emit('progress', { ...key, type: 'validation_completed', feedback: passedValidation, needsRepair: false }) })
    await screen.findByText('Native validation: Passed')
    assert.equal(gets, beforeProgress, 'Transient events must not refetch Thread data')
    await user.type(screen.getByLabelText('Steering'), 'Keep the harbor quiet')
    await user.click(screen.getByRole('button', { name: 'Send Steering' }))
    await screen.findByText('Keep the harbor quiet')
    await screen.findByText('Pending')
    assert.deepEqual(posted.at(-1), { action: 'steer', message: 'Keep the harbor quiet' })
    snapshot = { ...snapshot, messages: snapshot.messages.map(message => message.kind === 'steering'
      ? { ...message, payloadJson: JSON.stringify({ status: 'delivered' }) } : message) }
    await act(async () => { emit('progress', { ...key, type: 'steering_changed' }) })
    await screen.findByText('Delivered')
    assert.equal(screen.getAllByText('Keep the harbor quiet').length, 1)
    await user.click(screen.getByRole('button', { name: 'Pause' }))
    await screen.findByText('Pause requested · waiting for the active node to finish')
    assert.equal((screen.getByRole('button', { name: 'Pausing…' }) as HTMLButtonElement).disabled, true)
    assert.deepEqual(posted.at(-1), { action: 'pause' })
    snapshot = { ...snapshot, busy: false, inspection: { ...snapshot.inspection!, status: 'paused', draftSha: 'staged',
      pauseRequested: false, pendingAuthorPrompt: { kind: 'turn_pause', reason: 'requested' } } }
    await act(async () => { emit('progress', { ...key, type: 'thread_changed' }) })
    await screen.findByText('Paused at a safe boundary')
    assert.match(screen.getByRole('region', { name: 'Author interaction' }).textContent!, /Staged draft preserved: staged/)
    assert.equal((screen.getByLabelText('Author prompt') as HTMLTextAreaElement).disabled, true)
    await user.click(screen.getByRole('button', { name: 'Resume Turn' }))
    await waitFor(() => assert.deepEqual(posted.at(-1), { checkpointId: 'one', response: { kind: 'continue' } }))
    snapshot = { ...snapshot, busy: true, inspection: { ...snapshot.inspection!, status: 'active', pendingAuthorPrompt: null } }
    await act(async () => { emit('snapshot', snapshot) })
    await screen.findByText('Turn running')
    await user.click(screen.getByRole('button', { name: 'Cancel Turn' }))
    await screen.findByRole('group', { name: 'Confirm cancellation' })
    await user.click(screen.getByRole('button', { name: 'Keep working' }))
    assert.equal(screen.queryByRole('group', { name: 'Confirm cancellation' }), null)
    assert.deepEqual(posted.at(-1), { checkpointId: 'one', response: { kind: 'continue' } })
    await user.click(screen.getByRole('button', { name: 'Cancel Turn' }))
    await user.click(screen.getByRole('button', { name: 'Confirm Cancel' }))
    await screen.findByText('Turn cancelled')
    await screen.findByText('refs/noveltea/rescue/thread/draft')
    assert.deepEqual(posted.at(-1), { action: 'cancel' })
    assert.equal((screen.getByLabelText('Author prompt') as HTMLTextAreaElement).disabled, false)
  } finally {
    cleanup(); client.clear(); dom.window.close()
    globalThis.fetch = originalFetch
  }
})
