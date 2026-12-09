import assert from 'node:assert/strict'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import { newTrace, projectTrace, settleTrace } from '../src/lib/turn-trace'
import type { TurnEvent } from '@noveltea/engine'
import { subscribeThreadEvents, reconcileThreadFetch } from '../src/lib/thread-events'
import type { ThreadView, ServiceEvent } from '../src/lib/turn-service'
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost', pretendToBeVisual: true })
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
  Node: dom.window.Node, MutationObserver: dom.window.MutationObserver,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  Element: dom.window.Element, ShadowRoot: dom.window.ShadowRoot,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
})
const { ThreadChat, ThreadChatView } = await import('../src/components/thread-chat')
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
test('Archived Thread chat retains history without authoring or Turn controls', () => {
  const html = renderToStaticMarkup(<ThreadChatView view={view} mode="collaborative"
    setMode={noop} prompt="" setPrompt={noop} submit={noop} pending={false} connection="Live" control={noop} readOnly />)
  assert.match(html, /Fix typo/)
  assert.doesNotMatch(html, /aria-label="(?:Steering|Author prompt|Creative mode)"|>Pause<|>Cancel<|>Resume</)
})

test('historical Git commit failures and new Turn errors have compact notices with collapsed diagnostics', () => {
  const raw = 'Command failed: git commit-tree deadbeef -m Long private objective\n\nAuthor identity unknown\n\nfatal: unable to auto-detect email address'
  const rewind = 'Rewind to checkpoint previous'
  const messages: ThreadView['messages'] = [
    { ...view.messages[0]!, id: 'legacy-error', kind: 'system_notice', body: raw },
    { ...view.messages[0]!, id: 'new-error', kind: 'system_notice', body: 'Provider unavailable\n<script>bad()</script>', payloadJson: JSON.stringify({ severity: 'error' }) },
    { ...view.messages[0]!, id: 'rewind', kind: 'system_notice', body: rewind, payloadJson: JSON.stringify({ checkpointId: 'previous' }) },
  ]
  const html = renderToStaticMarkup(<ThreadChatView view={{ ...view, messages }} mode="collaborative"
    setMode={noop} prompt="" setPrompt={noop} submit={noop} pending={false} connection="Live" control={noop} />)
  const doc = new JSDOM(html).window.document
  const errors = Array.from(doc.querySelectorAll('[data-turn-notice="error"]'))
  assert.equal(errors.length, 2)
  assert.match(errors[0]!.querySelector('[data-slot="alert-title"]')!.textContent!, /Git commit could not be created/)
  assert.equal(errors[0]!.querySelector('details')!.hasAttribute('open'), false)
  assert.equal(errors[0]!.querySelector('details pre')!.textContent, raw)
  assert.equal(errors[1]!.querySelector('details pre')!.textContent, messages[1]!.body)
  assert.equal(errors[1]!.querySelector('script'), null)
  assert.equal(doc.querySelector('[data-turn-notice="info"]')?.textContent?.includes(rewind), true)
})

test('Thread chat renders durable messages and reconnect activity without duplication', () => {
  let trace = newTrace('segment', 'start')
  trace = projectTrace(trace, { ...key, type: 'unit_dispatched', unit: { objective: 'Fix typo', draftStep: 'step', skills: [] }, plan: [] })
  trace = projectTrace(trace, { ...key, type: 'node_started', node: 'independent_review', lens: 'continuity' })
  trace = projectTrace(trace, { ...key, type: 'usage_updated', delta: usage, total: usage })
  const html = renderToStaticMarkup(<ThreadChatView view={{ ...view, activeTrace: trace }} mode="autonomous"
    setMode={noop} prompt="" setPrompt={noop} submit={noop} pending={false} connection="Live" control={noop} />)
  assert.match(html, /Turn running/)
  assert.match(html, /Work unit: Fix typo/)
  assert.match(html, /independent review · continuity/)
  assert.match(html, /21 tokens/)
  assert.match(html, /aria-expanded="true"/)
  const settled = { ...view, busy: false, inspection: { ...view.inspection!, status: 'completed' as const, activeNodes: [] },
    activeTrace: trace, messages: [...view.messages, { ...view.messages[0]!, id: 'summary', kind: 'turn_summary',
      body: 'Turn completed', payloadJson: JSON.stringify({ trace: settleTrace(trace, { ...view.inspection!, status: 'completed' }) }) }] }
  const refreshed = renderToStaticMarkup(<ThreadChatView view={settled} mode="collaborative"
    setMode={noop} prompt="Next" setPrompt={noop} submit={noop} pending={false} connection="Live" control={noop} />)
  assert.doesNotMatch(refreshed, /Turn running/)
  assert.match(refreshed, /Author prompt/)
  assert.match(refreshed, /aria-expanded="false"/)
  assert.equal((refreshed.match(/Work unit dispatched/g) ?? []).length, 1)
})


test('a completed Turn summarizes its outcome and diff without expanding the Trace or shifting the composer', () => {
  const commitSha = 'b'.repeat(40)
  const settledInspection = { ...view.inspection!, status: 'completed' as const, commitSha, activeNodes: [] }
  const trace = settleTrace(newTrace('finished', 'resume'), settledInspection)
  const summary = { ...view.messages[0]!, id: 'finished', kind: 'turn_summary' as const,
    body: 'Turn completed', commitSha, payloadJson: JSON.stringify({ status: 'completed', trace, committedUnits: 3 }) }
  const settled = { ...view, busy: false, inspection: settledInspection, messages: [...view.messages, summary] }
  const render = (current: ThreadView, readOnly = false) => new JSDOM(renderToStaticMarkup(<ThreadChatView view={current} mode="collaborative"
    setMode={noop} prompt="" setPrompt={noop} submit={noop} pending={false} connection="Live" control={noop} openDiff={noop} readOnly={readOnly} />)).window.document
  const doc = render(settled)
  const outcome = doc.querySelector('[aria-label="Settled Trace"]')!
  assert.equal(outcome.querySelector('[aria-expanded]')?.getAttribute('aria-expanded'), 'false')
  assert.match(outcome.textContent!, /Requested work finished/)
  assert.match(outcome.querySelector('[aria-expanded]')!.textContent!, /3 Work units committed/)
  assert.match(outcome.querySelector('[aria-expanded]')!.textContent!, /21 tokens/)
  assert.ok(Array.from(outcome.querySelectorAll('button')).some(button => button.textContent === 'Review commit' && !button.closest('[aria-hidden=true]')))
  assert.match(outcome.textContent!, /Review commit/)
  assert.equal(doc.querySelector('form [role="status"]'), null)
  assert.equal(doc.querySelector('[data-turn-ready]'), null)
  assert.equal(render({ ...settled, busy: true, inspection: view.inspection }).querySelector('[data-turn-ready]'), null)
  assert.equal(render({ ...settled, inspection: { ...settledInspection, status: 'interrupted' } }).querySelector('[data-turn-ready]'), null)
  assert.equal(render(settled, true).querySelector('[data-turn-ready]'), null)
  const legacy = render({ ...settled, messages: [{ ...summary, payloadJson: JSON.stringify({ status: 'completed' }) }] })
  assert.match(legacy.querySelector('.transcript')?.textContent ?? '', /Requested work finished/)
})

test('assistant replies are visible Markdown outside the collapsed execution Trace', () => {
  const inspection = { ...view.inspection!, status: 'completed' as const, activeNodes: [] }
  const trace = settleTrace(newTrace('answered', 'start'), inspection)
  const messages = [...view.messages,
    { ...view.messages[0]!, id: 'summary', kind: 'turn_summary', commitSha: inspection.commitSha,
      body: 'Turn completed', payloadJson: JSON.stringify({ status: 'completed', trace, committedUnits: 0 }) },
    { ...view.messages[0]!, id: 'reply', kind: 'assistant_message', body: '**Mara** watches for the fleet.', payloadJson: null, commitSha: null },
  ]
  const doc = new JSDOM(renderToStaticMarkup(<ThreadChatView view={{ ...view, busy: false, inspection, messages }}
    mode="collaborative" setMode={noop} prompt="" setPrompt={noop} submit={noop} pending={false} connection="Live" control={noop} openDiff={noop} />)).window.document
  const reply = Array.from(doc.querySelectorAll('.transcript article')).find(article => article.textContent?.includes('watches for the fleet'))
  assert.equal(reply?.querySelector('strong')?.textContent, 'Mara')
  assert.match(reply?.textContent ?? '', /Studio/)
  assert.equal(reply?.closest('[aria-label="Settled Trace"]'), null)
  assert.equal(doc.querySelector('[aria-label="Settled Trace"] [aria-expanded]')?.getAttribute('aria-expanded'), 'false')
  assert.doesNotMatch(doc.querySelector('.transcript')?.textContent ?? '', /Review commit/)
})

test('Chat renders safe Markdown and keeps connection warnings and Turn controls in the composer', () => {
  const messages = [{ ...view.messages[0]!, body: '**Harbor** [unsafe](https://example.test) ![image](https://example.test/a.png)' }]
  for (const connection of ['Live', 'Connecting…', 'Reconnecting…', 'Sign in again']) {
    const doc = new JSDOM(renderToStaticMarkup(<ThreadChatView view={{ ...view, messages }} mode="collaborative"
      setMode={noop} prompt="" setPrompt={noop} submit={noop} pending={false} connection={connection} control={noop} />)).window.document
    assert.equal(doc.querySelector('.transcript strong')?.textContent, 'Harbor')
    assert.equal(doc.querySelector('.transcript a, .transcript img'), null)
    const composer = doc.querySelector('form')!
    assert.equal(composer.querySelector('[role="status"]')?.textContent ?? null, connection === 'Live' ? null : connection)
    assert.ok(Array.from(composer.querySelectorAll('button')).some(button => button.textContent === 'Pause'))
    assert.ok(Array.from(composer.querySelectorAll('button')).some(button => button.textContent === 'Cancel Turn'))
  }
})

test('paused and cancelled Traces retain an independently clickable commit diff in read-only history', async () => {
  const { render, cleanup, screen, within } = await import('@testing-library/react')
  const { default: userEvent } = await import('@testing-library/user-event')
  const user = userEvent.setup()
  const commitSha = 'b'.repeat(40)
  const diffs: unknown[] = []
  const messages = (['paused', 'cancelled'] as const).map(status => {
    const trace = settleTrace(newTrace(status, 'start'), { ...view.inspection!, status, commitSha })
    return { ...view.messages[0]!, id: status, kind: 'turn_summary' as const, body: 'Turn ' + status,
      commitSha, payloadJson: JSON.stringify({ status, trace, committedUnits: 0, rescueRef: status === 'cancelled' ? 'refs/rescue' : null }) }
  })
  try {
    render(<ThreadChatView view={{ ...view, busy: false, messages, inspection: { ...view.inspection!, status: 'cancelled' } }}
      mode="collaborative" setMode={noop} prompt="" setPrompt={noop} submit={noop} pending={false} connection="Live" control={noop}
      openDiff={diff => diffs.push(diff)} readOnly />)
    assert.equal(screen.queryByRole('form', { name: 'Thread composer' }), null)
    for (const [i, region] of screen.getAllByRole('region', { name: 'Settled Trace' }).entries()) {
      const trace = within(region)
      const toggle = trace.getByRole('button', { name: i === 0 ? /Turn paused/ : /Turn cancelled/ })
      assert.match(toggle.textContent ?? '', /0 Work units committed/)
      assert.equal(toggle.getAttribute('aria-expanded'), 'false')
      await user.click(trace.getByRole('button', { name: 'Review commit' }))
      assert.equal(toggle.getAttribute('aria-expanded'), 'false')
    }
    assert.deepEqual(diffs, [commitSha, commitSha])
  } finally { cleanup() }
})

test('Trace hover is passive, keyboard pinning is exclusive, and navigation preserves full SHAs and approval binding', async () => {
  const { render, cleanup, screen, within } = await import('@testing-library/react')
  const { default: userEvent } = await import('@testing-library/user-event')
  const user = userEvent.setup()
  const draftSha = 'a'.repeat(40), commitSha = 'b'.repeat(40)
  const approval = { checkpointId: 'approval', commitSha, draftSha }
  const historical = settleTrace(projectTrace(newTrace('history', 'start'), { ...key, type: 'checkpoint_committed', commitSha, changedPaths: ['characters/old.md'] }),
    { ...view.inspection!, status: 'completed', commitSha })
  const activeTrace = projectTrace(newTrace('active', 'resume'), { ...key, type: 'draft_snapshotted', draftSha, changedPaths: ['characters/new.md'] })
  const highlights: unknown[] = [], selections: unknown[] = []
  const current: ThreadView = { ...view, activeTrace, inspection: { ...view.inspection!, ...approval,
    pendingAuthorPrompt: { kind: 'foundation_approval', summary: 'Approve', draftSha, foundationId: 'creative-direction.harbor', foundationTitle: 'Harbor', foundationPath: 'creative-direction/harbor.md', decisions: [] } },
    messages: [...view.messages, { ...view.messages[0]!, id: 'history', kind: 'turn_summary', body: 'Turn completed', payloadJson: JSON.stringify({ trace: historical }) },
      { ...view.messages[0]!, id: 'legacy', kind: 'turn_summary', body: 'Legacy summary', payloadJson: '{"trace":{"steps":[null]}}' }] }
  try {
    render(<ThreadChatView view={current} mode="collaborative" setMode={noop} prompt="" setPrompt={noop} submit={noop}
      pending={false} connection="Live" control={noop} threadId={key.threadId}
      onHighlight={highlight => highlights.push(highlight)} onNavigate={selection => selections.push(selection)} />)
    assert.ok(screen.getByText('Legacy summary'))
    const live = within(screen.getByRole('region', { name: 'Active Trace' }))
    const old = within(screen.getByRole('region', { name: 'Settled Trace' }))
    await user.click(old.getByRole('button', { name: /Turn completed/ }))
    const liveStep = live.getByRole('button', { name: 'Staged draft' })
    const oldStep = old.getByRole('button', { name: 'Checkpoint committed' })
    await user.hover(liveStep)
    assert.deepEqual(highlights.at(-1), { threadId: key.threadId, paths: ['characters/new.md'], milestoneId: undefined, pinned: false })
    assert.equal(selections.length, 0)
    await user.unhover(liveStep)
    assert.equal(highlights.at(-1), null)
    liveStep.focus()
    await user.keyboard('{Enter}')
    assert.equal(liveStep.getAttribute('aria-pressed'), 'true')
    assert.deepEqual(highlights.at(-1), { threadId: key.threadId, paths: ['characters/new.md'], milestoneId: undefined, pinned: true })
    const count = highlights.length
    await user.hover(oldStep)
    await user.unhover(oldStep)
    assert.equal(highlights.length, count)
    oldStep.focus()
    await user.keyboard('{Enter}')
    assert.equal(liveStep.getAttribute('aria-pressed'), 'false')
    assert.equal(oldStep.getAttribute('aria-pressed'), 'true')
    await user.click(live.getByRole('button', { name: '1 changed files' }))
    await user.click(live.getByRole('button', { name: 'Open file' }))
    assert.deepEqual(selections.at(-1), { threadId: key.threadId, tab: 'explorer', path: 'characters/new.md', revision: draftSha })
    await user.click(live.getByRole('button', { name: 'Review draft' }))
    assert.deepEqual(selections.at(-1), { threadId: key.threadId, tab: 'diff', revision: approval })
    await user.click(old.getByRole('button', { name: 'Review commit' }))
    assert.deepEqual(selections.at(-1), { threadId: key.threadId, tab: 'diff', revision: commitSha })
  } finally { cleanup() }
})

test('composer submits both modes and reconnect replaces, rather than appends, the active view', async () => {
  const originalFetch = globalThis.fetch
  const { render, cleanup, screen, waitFor, act } = await import('@testing-library/react')
  const { default: userEvent } = await import('@testing-library/user-event')
  let seq = 0
  const version = () => ({ epoch: 'test', sequence: ++seq })
  let snapshot: ThreadView = { ...view, inspection: null, busy: false, messages: [], activeTrace: null, traceVersion: version() }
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
        snapshot = { ...snapshot, activeTrace: null, busy: false, inspection: { ...snapshot.inspection!, status: 'cancelled', cancelled: true, pauseRequested: false },
          messages: [...snapshot.messages, { ...view.messages[0]!, id: 'cancelled', kind: 'turn_summary', body: 'Turn cancelled',
            commitSha: 'base', payloadJson: JSON.stringify({ status: 'cancelled', rescueRef: 'refs/noveltea/rescue/thread/draft' }) }] }
      } else if (request.objective) {
        snapshot = { ...snapshot, messages: [...snapshot.messages, { ...view.messages[0]!, id: String(posted.length), body: request.objective }] }
      }
      snapshot = { ...snapshot, traceVersion: version() }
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
    await user.type(screen.getByLabelText('Author prompt'), 'Collaborative work{Enter}line')
    assert.equal(posted.length, 0)
    await user.keyboard('{Control>}{Enter}{/Control}')
    await screen.findByText(/Collaborative work/)
    await waitFor(() => assert.equal((screen.getByRole('combobox', { name: 'Creative mode' }) as HTMLButtonElement).disabled, false))
    screen.getByRole('combobox', { name: 'Creative mode' }).focus()
    await user.keyboard('{Enter}')
    await user.click(await screen.findByRole('option', { name: 'Autonomous' }))
    await user.type(screen.getByLabelText('Author prompt'), 'Autonomous work')
    await user.click(screen.getByRole('button', { name: 'Send' }))
    await screen.findByText('Autonomous work')
    assert.deepEqual(posted, [
      { objective: 'Collaborative work\nline', mode: 'collaborative' },
      { objective: 'Autonomous work', mode: 'autonomous' },
    ])
    snapshot = { ...view, messages: snapshot.messages, activeTrace: newTrace('live', 'start'), traceVersion: version() }
    const emit = (type: string, data: unknown) => stream.emit(type, data)
    const progress = (event: ServiceEvent) => {
      const trace = snapshot.activeTrace
      const activeTrace = trace && event.type !== 'thread_changed' && event.type !== 'steering_changed' ? projectTrace(trace, event as TurnEvent) : trace
      snapshot = { ...snapshot, activeTrace, traceVersion: version() }
      const frame = { ...event, activeTrace, traceVersion: snapshot.traceVersion }
      emit('progress', frame)
      return frame
    }
    await act(async () => { emit('snapshot', snapshot); emit('snapshot', snapshot) })
    await screen.findByText('Turn running')
    assert.equal(screen.getAllByText('Autonomous work').length, 1)
    const beforeProgress = gets
    const cumulative = { calls: 5, tokens: 42, costUsd: 0.05, elapsedMs: 50, tokenBreakdown: { input: 8, cacheRead: 25, cacheWrite: 2, output: 7 } }
    await act(async () => { const frame = progress({ ...key, type: 'usage_updated', total: cumulative, delta: usage }); emit('progress', frame) })
    await screen.findByText(/42 tokens/)
    await screen.findByText(/10 uncached input/)
    await screen.findByText(/25 cached input \(71.4% hit\)/)
    await screen.findByText(/7 output/)
    assert.equal(gets, beforeProgress)
    const validation = { diagnostics: [{ code: 'missing-field', message: 'Motivation is missing', path: 'characters/mara.md' }], protectionUnverified: false, milestoneReadiness: null }
    const review = { verdict: 'revise', summary: 'Clarify motivation', blockers: ['Explain the stakes'], suggestions: ['Tighten prose'] } as const
    snapshot = { ...snapshot, inspection: { ...snapshot.inspection!, validationFeedback: validation } }
    await act(async () => { progress({ ...key, type: 'validation_completed', feedback: validation, needsRepair: true }) })
    await screen.findByText('Native validation: Needs repair')
    await screen.findByText(/Motivation is missing/)
    const lens = { verdict: 'pass', summary: 'Continuity holds', blockers: [], suggestions: [] } as const
    snapshot = { ...snapshot, inspection: { ...snapshot.inspection!, reviewLensFeedback: { continuity: { ...lens, blockers: [], suggestions: [] } } } }
    await act(async () => { progress({ ...key, type: 'review_lens_completed', lens: 'continuity', feedback: { ...lens, blockers: [], suggestions: [] } }) })
    await screen.findByText('Editorial continuity: Pass')
    await act(async () => { emit('snapshot', snapshot) })
    await screen.findByText('Editorial continuity: Pass')
    const feedback = [{ ...review, blockers: [...review.blockers], suggestions: [...review.suggestions] }]
    snapshot = { ...snapshot, inspection: { ...snapshot.inspection!, reviewRound: 2, reviewerFeedback: feedback, reviewLensFeedback: {} } }
    await act(async () => { progress({ ...key, type: 'review_completed', reviewRound: 2, feedback }) })
    await screen.findByText('Editorial review: Revise · Round 2')
    await screen.findByText('Blocker: Explain the stakes')
    await act(async () => { emit('snapshot', snapshot); emit('snapshot', snapshot) })
    assert.equal(screen.getAllByText('Editorial review: Revise · Round 2').length, 1)
    assert.equal(screen.getAllByText('Native validation: Needs repair').length, 1)
    const passedValidation = { ...validation, diagnostics: [] }
    snapshot = { ...snapshot, inspection: { ...snapshot.inspection!, validationFeedback: passedValidation } }
    await act(async () => { progress({ ...key, type: 'validation_completed', feedback: passedValidation, needsRepair: false }) })
    await screen.findByText('Native validation: Passed')
    assert.equal(gets, beforeProgress, 'Transient events must not refetch Thread data')
    await user.type(screen.getByLabelText('Steering'), 'Keep the harbor quiet')
    await user.click(screen.getByRole('button', { name: 'Send Steering' }))
    await screen.findByText('Keep the harbor quiet')
    await screen.findByText('Pending')
    assert.deepEqual(posted.at(-1), { action: 'steer', message: 'Keep the harbor quiet' })
    snapshot = { ...snapshot, messages: snapshot.messages.map(message => message.kind === 'steering'
      ? { ...message, payloadJson: JSON.stringify({ status: 'delivered' }) } : message) }
    await act(async () => { progress({ ...key, type: 'steering_changed' }) })
    await screen.findByText('Delivered')
    assert.equal(screen.getAllByText('Keep the harbor quiet').length, 1)
    await user.click(screen.getByRole('button', { name: 'Pause' }))
    await screen.findByText('Pause requested · waiting for the active node to finish')
    assert.equal((screen.getByRole('button', { name: 'Pausing…' }) as HTMLButtonElement).disabled, true)
    assert.deepEqual(posted.at(-1), { action: 'pause' })
    snapshot = { ...snapshot, activeTrace: null, busy: false, inspection: { ...snapshot.inspection!, status: 'paused', draftSha: 'staged',
      pauseRequested: false, pendingAuthorPrompt: { kind: 'turn_pause', reason: 'requested' } } }
    await act(async () => { progress({ ...key, type: 'thread_changed' }) })
    await screen.findByText('Paused at a safe boundary')
    assert.match(screen.getByRole('region', { name: 'Author interaction' }).textContent!, /Staged draft preserved: staged/)
    assert.equal((screen.getByLabelText('Author prompt') as HTMLTextAreaElement).disabled, true)
    await user.click(screen.getByRole('button', { name: 'Resume Turn' }))
    await waitFor(() => assert.deepEqual(posted.at(-1), { checkpointId: 'one', response: { kind: 'continue' } }))
    snapshot = { ...snapshot, activeTrace: newTrace('resumed', 'resume'), traceVersion: version(), busy: true, inspection: { ...snapshot.inspection!, status: 'active', pendingAuthorPrompt: null } }
    await act(async () => { emit('snapshot', snapshot) })
    await screen.findByText('Turn running')
    await user.click(screen.getByRole('button', { name: 'Cancel Turn' }))
    await screen.findByRole('alertdialog', { name: 'Confirm cancellation' })
    await user.click(screen.getByRole('button', { name: 'Keep working' }))
    await waitFor(() => assert.equal(screen.queryByRole('alertdialog', { name: 'Confirm cancellation' }), null))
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

test('versioned shared streams retain progress for late subscribers and reject stale GETs', async () => {
  const originalFetch = globalThis.fetch
  let stream!: ReturnType<typeof testStream>
  globalThis.fetch = async (_url, init) => {
    stream = testStream(init?.signal)
    return stream.response
  }
  const seen: number[] = []
  const initial: ThreadView = { ...view, activeTrace: newTrace('live', 'start'), traceVersion: { epoch: 'worker', sequence: 1 } }
  const unsubscribe = subscribeThreadEvents(key.threadId, { onProgress: e => seen.push(e.traceVersion!.sequence) })
  let late: (() => void) | undefined
  try {
    stream.emit('snapshot', initial)
    await tick()
    const event = { ...key, type: 'node_started', node: 'independent_review', lens: 'continuity' } as const
    const first = projectTrace(initial.activeTrace!, event)
    const second = projectTrace(first, event)
    const frame = { ...event, activeTrace: first, traceVersion: { epoch: 'worker', sequence: 2 } }
    stream.emit('progress', frame)
    stream.emit('progress', frame)
    stream.emit('progress', { ...frame, threadId: 'other', traceVersion: { epoch: 'worker', sequence: 3 } })
    stream.emit('progress', { ...frame, activeTrace: second, traceVersion: { epoch: 'worker', sequence: 3 } })
    await tick()
    assert.deepEqual(seen, [2, 3])
    assert.deepEqual(reconcileThreadFetch(key.threadId, initial).activeTrace, second)
    // Durable Steering update is newer than the last accepted inspection,
    // even though transient Trace progress has already advanced further.
    stream.emit('progress', { ...key, type: 'steering_changed', activeTrace: second, traceVersion: { epoch: 'worker', sequence: 4 } })
    const third = projectTrace(second, event)
    stream.emit('progress', { ...frame, activeTrace: third, traceVersion: { epoch: 'worker', sequence: 5 } })
    await tick()
    const messages = [{ ...view.messages[0]!, id: 'new-steering', kind: 'steering', body: 'New Steering' }]
    const merged = reconcileThreadFetch(key.threadId, { ...initial, messages, traceVersion: { epoch: 'worker', sequence: 4 } })
    assert.deepEqual(merged.messages, messages)
    assert.deepEqual(merged.activeTrace, third)
    assert.equal(merged.traceVersion?.sequence, 5)
    assert.deepEqual(reconcileThreadFetch(key.threadId, initial).messages, messages)
    let received: ThreadView | undefined
    late = subscribeThreadEvents(key.threadId, { onSnapshot: snapshot => { received = snapshot } })
    assert.deepEqual(received?.activeTrace, third)
    assert.deepEqual(received?.messages, messages)
  } finally { late?.(); unsubscribe(); globalThis.fetch = originalFetch }
})

test('usage summary displays cached and uncached tokens separately without guessing legacy totals', async () => {
  const { UsageSummary } = await import('../src/components/usage-summary')
  const usage = { calls: 10, tokens: 1000000, costUsd: 0.05,
    tokenBreakdown: { input: 50000, cacheRead: 900000, cacheWrite: 20000, output: 30000 } }
  const markup = renderToStaticMarkup(<UsageSummary usage={usage} />)
  assert.match(markup, /70,000 uncached input/)
  assert.match(markup, /900,000 cached input/)
  assert.match(markup, /30,000 output/)
  assert.match(markup, /20,000 cache writes/)
  assert.match(renderToStaticMarkup(<UsageSummary usage={{ ...usage, tokenBreakdown: undefined }} />), /Cache breakdown unavailable/)
  assert.match(renderToStaticMarkup(<UsageSummary usage={{ ...usage, tokens: 10 }} />), /Cache breakdown unavailable/)
})
