import assert from 'node:assert/strict'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import { ThreadChat, ThreadChatView, activityFromSnapshot, applyActivityEvent } from '../src/components/thread-chat'
import type { ThreadView } from '../src/lib/turn-service'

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
  const originalSource = globalThis.EventSource
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node, MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  })
  const { render, cleanup, screen, waitFor, act } = await import('@testing-library/react')
  const { default: userEvent } = await import('@testing-library/user-event')
  let snapshot: ThreadView = { ...view, inspection: null, busy: false, messages: [] }
  let source: EventTarget
  class TestSource extends EventTarget {
    onerror: (() => void) | null = null
    constructor() { super(); source = this }
    close() {}
  }
  const posted: unknown[] = []
  globalThis.EventSource = TestSource as unknown as typeof EventSource
  globalThis.fetch = async (_input, init) => {
    if (init?.method === 'POST') {
      posted.push(JSON.parse(String(init.body)))
      const request = posted.at(-1) as { objective: string }
      snapshot = { ...snapshot, messages: [...snapshot.messages, { ...view.messages[0]!, id: String(posted.length), body: request.objective }] }
      return new Response(null, { status: 202 })
    }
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
    const emit = (type: string, data: unknown) => source.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }))
    await act(async () => { emit('snapshot', snapshot); emit('snapshot', snapshot) })
    await screen.findByText('Turn running')
    assert.equal(screen.getAllByText('Autonomous work').length, 1)
    snapshot = { ...snapshot, inspection: { ...snapshot.inspection!, reviewRound: 2 } }
    await act(async () => { emit('progress', { ...key, type: 'review_completed', reviewRound: 2, feedback: [] }) })
    await screen.findByText('Review round 2')
  } finally {
    cleanup(); client.clear(); dom.window.close()
    globalThis.fetch = originalFetch; globalThis.EventSource = originalSource
  }
})
