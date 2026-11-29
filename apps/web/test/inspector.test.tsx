import assert from 'node:assert/strict'
import { after, afterEach, test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { recordHighlights, applyInspectorEvent, type Catalog } from '../src/lib/story-inspector'

import { JSDOM } from 'jsdom'
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost', pretendToBeVisual: true })
class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
class DOMMatrixStub { m41 = 0; m42 = 0; a = 1; d = 1 }
Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage,
  HTMLElement: dom.window.HTMLElement, SVGElement: dom.window.SVGElement, Element: dom.window.Element, Node: dom.window.Node,
  MouseEvent: dom.window.MouseEvent, MutationObserver: dom.window.MutationObserver, ResizeObserver: ResizeObserverStub,
  DOMMatrix: DOMMatrixStub, DOMMatrixReadOnly: DOMMatrixStub,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window), requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window) })
const { Inspector, Outline, Explorer, Diff } = await import('../src/components/story-inspector')
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
const { render, cleanup, screen, waitFor, act } = await import('@testing-library/react')
const { default: userEvent } = await import('@testing-library/user-event')
afterEach(cleanup)
after(() => dom.window.close())

const catalog: Catalog = {
  revision: 'draft', commitSha: 'base', draftSha: 'draft', valid: true,
  records: [{ id: 'milestone.one', type: 'milestone', path: 'milestones/one.md', title: 'One', status: 'draft' },
    { id: 'authored-content.text', type: 'authored-content', path: 'authored-content/text.md', title: 'Text', status: 'draft', wordCount: 42 }],
  files: [{ path: 'milestones/one.md', size: 100 }, { path: 'authored-content/text.md', size: 150, wordCount: 42 }], diagnostics: [], readiness: { foundation: 'passed' }, approvedReadiness: {},
  totalWordCount: 42, routes: [{ id: 'route', wordCount: 42, totalMinutes: 3 }], stagedPaths: [], verifiedPaths: [], milestoneIds: [],
}
test('Story inspector has five tabs and Outline groups native records and activity', () => {
  const html = renderToStaticMarkup(<Inspector />)
  for (const tab of ['Outline', 'Explorer', 'Graph', 'Diff', 'Timeline']) assert.match(html, new RegExp(tab))
  const activity = applyInspectorEvent({ milestoneIds: ['milestone.one'] }, {
    type: 'draft_snapshotted', ownerId: 'owner', threadId: 'thread', draftSha: 'draft', changedPaths: ['authored-content/text.md'],
  })
  const highlights = recordHighlights(catalog, activity)
  assert.deepEqual(highlights, { 'milestone.one': 'working', 'authored-content.text': 'staged' })
  const verified = applyInspectorEvent(activity, {
    type: 'checkpoint_committed', ownerId: 'owner', threadId: 'thread', commitSha: 'verified', changedPaths: ['authored-content/text.md'],
  })
  assert.deepEqual(recordHighlights(catalog, verified), { 'authored-content.text': 'verified' })
  const outline = renderToStaticMarkup(<Outline catalog={catalog} highlights={highlights} open={() => {}} />)
  for (const value of ['Milestones', 'Authored Content', 'working', 'staged', '42', 'passed']) assert.match(outline, new RegExp(value))
})
test('Explorer and Diff render read-only content without executing markup', () => {
  const explorer = renderToStaticMarkup(<Explorer files={catalog.files} selected="milestones/one.md" select={() => {}}
    markdown={'---\nid: milestone.one\n---\n# Heading\n<script>alert(1)</script>\n[link](https://example.com) ![image](https://example.com/image.png)'} />)
  assert.match(explorer, /one.md/)
  assert.match(explorer, /42 words/)
  assert.match(explorer, /milestone.one/)
  assert.match(explorer, /<h1>Heading<\/h1>/)
  assert.doesNotMatch(explorer, /<script>|<a |<img /)
  const diff = renderToStaticMarkup(<Diff diff={{ revision: 'draft', base: 'base', files: [{ path: 'milestones/one.md', patch: '@@ -1 +1 @@\n-old\n+new' }] }} />)
  assert.match(diff, /-old/)
  assert.match(diff, /\+new/)
})

test('Outline exposes trace badges and explicit Graph action without changing the opened record', () => {
  const html = renderToStaticMarkup(<Outline catalog={catalog} highlights={{}} open={() => {}} onFocusGraph={() => {}}
    traceHighlight={{ threadId: 'thread', paths: ['authored-content/text.md'], pinned: true }} />)
  assert.equal((html.match(/Pinned trace/g) ?? []).length, 1)
  assert.match(html, /aria-label="Focus in Graph: Text"/)
  assert.match(html, /aria-label="Focus in Graph: One"/)
})

test('passive trace updates preserve keyboard focus; Graph focus is an explicit record action', async () => {
  const user = userEvent.setup()
  const actions: string[] = []
  const props = { catalog, highlights: {}, open: (path: string) => actions.push(path), onFocusGraph: (id: string) => actions.push(id) }
  const view = render(<Outline {...props} />)
  const focus = screen.getByRole('button', { name: 'Focus in Graph: Text' })
  focus.focus()
  view.rerender(<Outline {...props} traceHighlight={{ threadId: 'thread', paths: ['milestones/one.md'], pinned: false }} />)
  assert.equal(document.activeElement, focus)
  assert.deepEqual(actions, [])
  await user.keyboard('{Enter}')
  assert.deepEqual(actions, ['authored-content.text'])
})

test('Inspector ignores cross-Thread intents, follows a renamed record and reports a missing record', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, gcTime: 0, retry: false } } })
  const sha = 'a'.repeat(40)
  const renamed = 'milestones/renamed.md'
  const current: Catalog = { ...catalog, revision: sha, commitSha: sha, draftSha: null,
    records: [{ ...catalog.records[0]!, path: renamed }], files: [{ path: renamed, size: 10 }] }
  client.setQueryData(['story-catalog', 'thread'], current)
  client.setQueryData(['story-file', 'thread', sha, renamed], { revision: sha, path: renamed, markdown: '# Renamed record' })
  const originalFetch = globalThis.fetch
  // No transport events are needed to exercise navigation, but the live
  // subscription still mounts. Treat the test connection as unauthorized.
  globalThis.fetch = async () => new Response(null, { status: 401 })
  const ui = (selection?: import('../src/lib/story-inspector').InspectorSelection, traceHighlight?: import('../src/lib/story-inspector').TraceHighlight) =>
    <QueryClientProvider client={client}><Inspector threadId="thread" selection={selection} traceHighlight={traceHighlight} /></QueryClientProvider>
  try {
    const view = render(ui({ threadId: 'other', tab: 'explorer', path: renamed },
      { threadId: 'other', paths: [renamed], pinned: true }))
    assert.equal(screen.getByRole('tab', { name: 'Outline' }).getAttribute('aria-selected'), 'true')
    assert.equal(screen.queryByText('Pinned trace'), null)
    view.rerender(ui({ threadId: 'thread', tab: 'explorer', recordId: 'milestone.one', path: 'milestones/one.md', revision: sha, focusToken: 1 }))
    await screen.findByRole('heading', { name: 'Renamed record' })
    await act(async () => client.setQueryData(['story-catalog', 'thread'], { ...current, records: [], files: [] }))
    await screen.findByText('This record or file is no longer available in the current revision.')
    assert.equal(screen.queryByRole('heading', { name: 'Renamed record' }), null)
    view.rerender(ui(undefined, { threadId: 'thread', paths: [renamed], pinned: false }))
    await waitFor(() => assert.equal(screen.getByRole('tab', { name: 'Explorer' }).getAttribute('aria-selected'), 'true'))
    view.rerender(ui({ threadId: 'thread', tab: 'graph', recordId: 'milestone.one', focusToken: 2 }))
    await waitFor(() => assert.equal(screen.getByRole('tab', { name: 'Graph' }).getAttribute('aria-selected'), 'true'))
  } finally { cleanup(); client.clear(); globalThis.fetch = originalFetch }
})
