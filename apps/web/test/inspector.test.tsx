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
const { Inspector: ConnectedInspector, Outline, Explorer, Diff } = await import('../src/components/story-inspector')
const { StoryReader } = await import('../src/components/story-reader')
const { useEffect, useState } = await import('react')
const { selectionSearch, selectionApproval, validateInspectorSearch } = await import('../src/lib/inspector-navigation')
import type { InspectorApproval, InspectorSearch } from '../src/lib/inspector-navigation'
import type { InspectorSelection, StoryRecord, StoryScenes, TraceHighlight } from '../src/lib/story-inspector'
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
const { render, cleanup, screen, waitFor, act } = await import('@testing-library/react')
const { default: userEvent } = await import('@testing-library/user-event')
afterEach(cleanup)
after(() => dom.window.close())

// Unit tests drive the same controlled Inspector interface as the Thread
// route; external selections represent history navigation, not hidden tab state.
function Inspector({ threadId, selection, traceHighlight }: {
  threadId?: string; selection?: InspectorSelection; traceHighlight?: TraceHighlight
} = {}) {
  const initial = () => selection && selection.threadId === threadId
    ? { search: validateInspectorSearch(selectionSearch(selection)), approval: selectionApproval(selection) }
    : { search: validateInspectorSearch({}), approval: undefined }
  const [entry, setEntry] = useState(initial)
  useEffect(() => { if (selection?.threadId === threadId && selection) setEntry(initial()) }, [selection, threadId])
  return <ConnectedInspector threadId={threadId} traceHighlight={traceHighlight} navigation={{
    ...entry, invalid: [], push: (search: InspectorSearch, approval?: InspectorApproval) => setEntry({ search: validateInspectorSearch(search), approval }),
  }} />
}

const catalog: Catalog = {
  revision: 'draft', commitSha: 'base', draftSha: 'draft', valid: true,
  records: [{ id: 'milestone.one', type: 'milestone', path: 'milestones/one.md', title: 'One', status: 'draft' },
    { id: 'authored-content.text', type: 'authored-content', path: 'authored-content/text.md', title: 'Text', status: 'draft', wordCount: 42 }],
  files: [{ path: 'milestones/one.md', size: 100 }, { path: 'authored-content/text.md', size: 150, wordCount: 42 }], diagnostics: [], readiness: { foundation: 'passed' }, approvedReadiness: {},
  totalWordCount: 42, routes: [
    { id: 'range', wordCount: 42, totalMinutes: { min_minutes: 3.5, max_minutes: 8 } },
    { id: 'exact', wordCount: 42, totalMinutes: { min_minutes: 5, max_minutes: 5 } },
    { id: 'unknown', wordCount: null, totalMinutes: null },
  ].map(route => ({ ...route, completedEvents: [], chosenBranches: [], milestones: [], authoredContentIds: [], choiceOutcomes: [] })), stagedPaths: [], verifiedPaths: [], milestoneIds: [],
}
test('Story inspector has six tabs and Outline groups native records and activity', () => {
  const html = renderToStaticMarkup(<Inspector />)
  for (const tab of ['Read', 'Outline', 'Files', 'Graph', 'Diff', 'History']) assert.match(html, new RegExp(tab))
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
  for (const value of ['Chronological Progression', 'Chronology unavailable', 'working', 'staged', '42', 'passed']) assert.match(outline, new RegExp(value))
  assert.match(outline, /3\.5–8 min/)
  assert.match(outline, /5 min/)
  assert.match(outline, /Unknown min/)
})
test('Explorer and Diff render read-only content without executing markup', () => {
  const explorer = renderToStaticMarkup(<Explorer files={catalog.files} selected="milestones/one.md" select={() => {}}
    markdown={'---\nid: milestone.one\n---\n# Heading\n<script>alert(1)</script>\n[link](https://example.com) ![image](https://example.com/image.png)'} />)
  assert.match(explorer, /one.md/)
  assert.match(explorer, /42 words/)
  assert.match(explorer, /YAML frontmatter/)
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
    view.rerender(ui({ threadId: 'thread', tab: 'explorer', recordId: 'milestone.one', path: 'milestones/one.md', focusToken: 1 }))
    await screen.findByRole('heading', { name: 'Renamed record' })
    await act(async () => client.setQueryData(['story-catalog', 'thread'], { ...current, records: [], files: [] }))
    await screen.findByText('This record or file is no longer available in the current revision.')
    assert.equal(screen.queryByRole('heading', { name: 'Renamed record' }), null)
    view.rerender(ui(undefined, { threadId: 'thread', paths: [renamed], pinned: false }))
    await waitFor(() => assert.equal(screen.getByRole('tab', { name: 'Files' }).getAttribute('aria-selected'), 'true'))
    view.rerender(ui({ threadId: 'thread', tab: 'graph', recordId: 'milestone.one', focusToken: 2 }))
    await waitFor(() => assert.equal(screen.getByRole('tab', { name: 'Graph' }).getAttribute('aria-selected'), 'true'))
  } finally { cleanup(); client.clear(); globalThis.fetch = originalFetch }
})

test('expired historical file has an explicit unavailable state and recovers to current content', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, gcTime: Infinity, retry: false } } })
  const current = { ...catalog, revision: 'a'.repeat(40), commitSha: 'a'.repeat(40), draftSha: null }
  const expired = 'b'.repeat(40)
  const path = 'milestones/one.md'
  client.setQueryData(['story-catalog', 'thread'], current)
  client.setQueryData(['story-file', 'thread', current.revision, path], { revision: current.revision, path, markdown: '# Current file' })
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response(null, { status: 401 })
  // Inject the server-function failure at its public query boundary.
  client.setQueryData(['story-catalog-revision', 'thread', expired], { ...current, revision: expired, commitSha: expired })
  const query = client.getQueryCache().build(client, { queryKey: ['story-file', 'thread', expired, path], queryFn: async () => { throw new Response(null, { status: 404 }) }, retry: false })
  await query.fetch().catch(() => {})
  try {
    render(<QueryClientProvider client={client}><Inspector threadId="thread" selection={{ threadId: 'thread', tab: 'explorer', path, revision: expired }} /></QueryClientProvider>)
    await screen.findByText('This Story file or revision is unavailable.')
    assert.equal(screen.queryByRole('heading', { name: path }), null)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Return to current revision' }))
    await screen.findByRole('heading', { name: 'Current file' })
  } finally { cleanup(); client.clear(); globalThis.fetch = original }
})

test('explicit historical Graph intent selects the authorized historical catalog, not current records', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, gcTime: Infinity, retry: false } } })
  const current = { ...catalog, revision: 'a'.repeat(40), commitSha: 'a'.repeat(40), draftSha: null }
  const historical = { ...current, revision: 'b'.repeat(40), commitSha: 'b'.repeat(40),
    records: [{ id: 'milestone.old', type: 'milestone', title: 'Historical milestone', status: 'draft', path: 'milestones/old.md' }],
    files: [{ path: 'milestones/old.md', size: 10 }] }
  client.setQueryData(['story-catalog', 'thread'], current)
  client.setQueryData(['story-catalog-revision', 'thread', historical.revision], historical)
  const graph = { revision: historical.revision, selectedId: 'milestone.old', scope: 'focused', maxFiles: 128, records: historical.records, edges: [] }
  client.setQueryData(['story-graph', 'thread', historical.revision, graph.selectedId, graph.scope], {
    threadId: 'thread', revision: graph.revision, id: graph.selectedId, scope: graph.scope, graph,
  })
  client.setQueryData(['story-file', 'thread', historical.revision, 'milestones/old.md'], {
    revision: historical.revision, path: 'milestones/old.md', markdown: '# Historical file',
  })
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response(null, { status: 401 })
  try {
    render(<QueryClientProvider client={client}><Inspector threadId="thread" selection={{ threadId: 'thread', tab: 'graph', recordId: 'milestone.old', revision: historical.revision, focusToken: 1 }} /></QueryClientProvider>)
    await screen.findByText('Committed revision · ' + historical.revision.slice(0, 8))
    await screen.findByRole('button', { name: 'Open in Files' })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Open in Files' }))
    await screen.findByRole('heading', { name: 'Historical file' })
    await screen.findByText('Committed revision · ' + historical.revision.slice(0, 8))
    await user.click(screen.getByRole('tab', { name: 'Graph' }))
    await user.click(await screen.findByRole('button', { name: 'Return to current revision' }))
    await screen.findByText('Committed revision · ' + current.revision.slice(0, 8))
  } finally { cleanup(); client.clear(); globalThis.fetch = original }
})

test('historical Graph renders independently of a failed current catalog and exposes historical recovery', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, gcTime: Infinity, retry: false, retryOnMount: false } } })
  const historical = { ...catalog, revision: 'b'.repeat(40), commitSha: 'b'.repeat(40), draftSha: null }
  const unavailable = 'c'.repeat(40)
  const failCatalog = async (key: string[]) => {
    const query = client.getQueryCache().build(client, { queryKey: key, queryFn: async () => { throw new Response(null, { status: 404 }) }, retry: false })
    await query.fetch().catch(() => {})
  }
  await failCatalog(['story-catalog', 'thread'])
  await failCatalog(['story-catalog-revision', 'thread', unavailable])
  client.setQueryData(['story-catalog-revision', 'thread', historical.revision], historical)
  const graph = { revision: historical.revision, selectedId: 'milestone.one', scope: 'focused', maxFiles: 128, records: historical.records, edges: [] }
  client.setQueryData(['story-graph', 'thread', historical.revision, graph.selectedId, graph.scope], {
    threadId: 'thread', revision: graph.revision, id: graph.selectedId, scope: graph.scope, graph,
  })
  client.setQueryData(['story-file', 'thread', historical.revision, 'milestones/one.md'], {
    revision: historical.revision, path: 'milestones/one.md', markdown: '# Historical file despite current failure',
  })
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response(null, { status: 401 })
  const ui = (revision: string, focusToken: number) =>
    <QueryClientProvider client={client}><Inspector threadId="thread" selection={{ threadId: 'thread', tab: 'graph', revision, recordId: graph.selectedId, focusToken }} /></QueryClientProvider>
  try {
    const view = render(ui(historical.revision, 1))
    await screen.findByText('Committed revision · ' + historical.revision.slice(0, 8))
    await screen.findByRole('button', { name: 'Open in Files' })
    assert.equal(screen.queryByText('Unable to load Story information.'), null)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Open in Files' }))
    await screen.findByRole('heading', { name: 'Historical file despite current failure' })
    assert.equal(screen.queryByText('Unable to load Story information.'), null)
    await user.click(screen.getByRole('tab', { name: 'Graph' }))
    view.rerender(ui(unavailable, 2))
    await screen.findByText('This Story revision is unavailable.')
    assert.equal(screen.queryByRole('button', { name: 'Open in Files' }), null)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Return to current revision' }))
    await screen.findByText('Unable to load Story information.')
  } finally { cleanup(); client.clear(); globalThis.fetch = original }
})

test('Explorer opened from a SHA-pinned Graph stays pinned across file selection and live head advancement', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, gcTime: Infinity, retry: false } } })
  const head = { ...catalog, revision: 'a'.repeat(40), commitSha: 'a'.repeat(40), draftSha: null }
  const next = { ...head, revision: 'b'.repeat(40), commitSha: 'b'.repeat(40) }
  const first = head.records[0]!
  const second = head.records[1]!
  client.setQueryData(['story-catalog', 'thread'], head)
  client.setQueryData(['story-catalog-revision', 'thread', head.revision], head)
  const graph = { revision: head.revision, selectedId: first.id, scope: 'focused', maxFiles: 128, records: head.records, edges: [] }
  client.setQueryData(['story-graph', 'thread', head.revision, graph.selectedId, graph.scope], {
    threadId: 'thread', revision: graph.revision, id: graph.selectedId, scope: graph.scope, graph,
  })
  for (const [revision, path, markdown] of [
    [head.revision, first.path, '# First pinned file'],
    [head.revision, second.path, '# Second pinned file'],
    [next.revision, second.path, '# Second live file'],
  ]) client.setQueryData(['story-file', 'thread', revision, path], { revision, path, markdown })
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response(null, { status: 401 })
  try {
    render(<QueryClientProvider client={client}><Inspector threadId="thread" selection={{ threadId: 'thread', tab: 'graph', revision: head.revision, recordId: first.id, focusToken: 1 }} /></QueryClientProvider>)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Open in Files' }))
    await screen.findByRole('heading', { name: 'First pinned file' })
    await user.click(screen.getByRole('button', { name: /text\.md/ }))
    await screen.findByRole('heading', { name: 'Second pinned file' })
    await act(async () => client.setQueryData(['story-catalog', 'thread'], next))
    await screen.findByRole('heading', { name: 'Second pinned file' })
    assert.equal(screen.queryByRole('heading', { name: 'Second live file' }), null)
    await screen.findByText('Committed revision · ' + head.revision.slice(0, 8))
    await user.click(screen.getByRole('button', { name: 'Return to current revision' }))
    await screen.findByRole('heading', { name: 'Second live file' })
  } finally { cleanup(); client.clear(); globalThis.fetch = original }
})

test('direct pinned Explorer navigation uses only its own catalog even when the live catalog fails', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, gcTime: Infinity, retry: false, retryOnMount: false } } })
  const pinned = { ...catalog, revision: 'b'.repeat(40), commitSha: 'b'.repeat(40), draftSha: null }
  const unavailable = 'c'.repeat(40)
  const failCatalog = async (key: string[]) => {
    const query = client.getQueryCache().build(client, { queryKey: key, queryFn: async () => { throw new Response(null, { status: 404 }) }, retry: false })
    await query.fetch().catch(() => {})
  }
  await failCatalog(['story-catalog', 'thread'])
  await failCatalog(['story-catalog-revision', 'thread', unavailable])
  client.setQueryData(['story-catalog-revision', 'thread', pinned.revision], pinned)
  const first = pinned.records[0]!
  const second = pinned.records[1]!
  client.setQueryData(['story-file', 'thread', pinned.revision, first.path], { revision: pinned.revision, path: first.path, markdown: '# Direct pinned file' })
  client.setQueryData(['story-file', 'thread', pinned.revision, second.path], { revision: pinned.revision, path: second.path, markdown: '# Another pinned file' })
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response(null, { status: 401 })
  const ui = (selection: import('../src/lib/story-inspector').InspectorSelection) =>
    <QueryClientProvider client={client}><Inspector threadId="thread" selection={selection} /></QueryClientProvider>
  try {
    const view = render(ui({ threadId: 'thread', tab: 'explorer', revision: pinned.revision, recordId: first.id, focusToken: 1 }))
    await screen.findByRole('heading', { name: 'Direct pinned file' })
    assert.equal(screen.queryByText('Unable to load Story information.'), null)
    // Restoring the previous URL restores its pinned Explorer record.
    view.rerender(ui({ threadId: 'thread', tab: 'graph', revision: pinned.revision, recordId: second.id, focusToken: 2 }))
    await screen.findByRole('tab', { name: 'Graph', selected: true })
    const user = userEvent.setup()
    view.rerender(ui({ threadId: 'thread', tab: 'explorer', revision: pinned.revision, recordId: first.id, focusToken: 3 }))
    await screen.findByRole('heading', { name: 'Direct pinned file' })
    await user.click(screen.getByRole('button', { name: /text\.md/ }))
    await screen.findByRole('heading', { name: 'Another pinned file' })
    view.rerender(ui({ threadId: 'thread', tab: 'explorer', revision: unavailable, path: first.path, focusToken: 3 }))
    await screen.findByText('This Story file or revision is unavailable.')
    assert.equal(screen.queryByRole('heading', { name: 'Another pinned file' }), null)
    await user.click(screen.getByRole('button', { name: 'Return to current revision' }))
    await screen.findByText('Unable to load Story information.')
  } finally { cleanup(); client.clear(); globalThis.fetch = original }
})

test('Read route selection is URL-controlled and stale witnessed routes fall back visibly', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, gcTime: Infinity, retry: false } } })
  const current: Catalog = { ...catalog, routes: catalog.routes.map((route, index) => ({ ...route, id: 'xxh3-128:' + String(index + 1).repeat(32), choiceOutcomes: [{ choicePointId: 'choice-point.note', title: 'Share the note?', outcome: ['hide', 'share', 'wait'][index]!, summary: 'Share the note?: ' + ['hide', 'share', 'wait'][index] }] })) }
  client.setQueryData(['story-catalog', 'thread'], current)
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(null, { status: 401 })
  const entries: InspectorSearch[] = []
  const ui = (search: InspectorSearch) => <QueryClientProvider client={client}><ConnectedInspector threadId="thread" navigation={{
    search, invalid: [], push: next => entries.push(next),
  }} /></QueryClientProvider>
  try {
    const view = render(ui({ tab: 'read' }))
    await screen.findByText('42 authored words · 3.5–8 min')
    const user = userEvent.setup()
    await user.click(screen.getByRole('combobox', { name: 'Reading route' }))
    await user.click(await screen.findByRole('option', { name: /Share the note\?: share/ }))
    assert.deepEqual(entries, [{ tab: 'read', route: current.routes[1]!.id }])
    view.rerender(ui(entries[0]!))
    await screen.findByText('42 authored words · 5 min')
    view.rerender(ui({ tab: 'read' }))
    await screen.findByText('42 authored words · 3.5–8 min')
    view.rerender(ui({ tab: 'read', route: 'xxh3-128:' + 'f'.repeat(32) }))
    await screen.findByText(/This reading route is no longer available/)
    await screen.findByText('42 authored words · 3.5–8 min')
  } finally { cleanup(); client.clear(); globalThis.fetch = originalFetch }
})

const readerRecord = (type: string, id: string, title: string, fields: Partial<StoryRecord> = {}): StoryRecord =>
  ({ id: type + '.' + id, type, title, path: type + '/' + id + '.md', status: 'draft', ...fields })
const opening = readerRecord('event', 'z-opening', 'Opening', { chronologyLayer: 0 })
const decision = readerRecord('event', 'a-decision', 'Decision', { chronologyLayer: 1, hasBranchAlternatives: true })
const optionalBeat = readerRecord('event', 'optional', 'Optional encounter', { chronologyLayer: 1, participants: ['character.ada'], consequences: ['Ada learns the truth.'] })
const ending = readerRecord('event', 'ending', 'Ending', { chronologyLayer: 2 })
const sharedScene = readerRecord('authored-content', 'z-shared', 'Shared scene', { chronologyLayer: 0, events: [decision.id, opening.id] })
const endingScene = readerRecord('authored-content', 'a-end', 'Ending scene', { chronologyLayer: 2, events: [ending.id] })
const unusedScene = readerRecord('authored-content', 'unused', 'Unplaced scene', { chronologyLayer: null, events: [] })
const readerRoutes = [
  { id: 'xxh3-128:' + 'a'.repeat(32), wordCount: 42, totalMinutes: { min_minutes: 3.5, max_minutes: 8 },
    completedEvents: [opening.id, decision.id, optionalBeat.id, ending.id], chosenBranches: [opening.id + '#start/only', decision.id + '#choose/share'],
    authoredContentIds: [sharedScene.id, endingScene.id], milestones: [
      { milestoneId: 'milestone.z-first', alternative: 0, events: [decision.id, opening.id] },
      { milestoneId: 'milestone.a-last', alternative: 0, events: [ending.id] }],
    choiceOutcomes: [{ choicePointId: 'choice-point.note', title: 'Share the note?', outcome: 'share', summary: 'Share the note?: share' }] },
  { id: 'xxh3-128:' + 'b'.repeat(32), wordCount: 42, totalMinutes: { min_minutes: 5, max_minutes: 5 },
    completedEvents: [opening.id, decision.id, ending.id], chosenBranches: [opening.id + '#start/only', decision.id + '#choose/hide'],
    authoredContentIds: [sharedScene.id, endingScene.id], milestones: [
      { milestoneId: 'milestone.z-first', alternative: 0, events: [decision.id, opening.id] },
      { milestoneId: 'milestone.a-last', alternative: 0, events: [ending.id] }],
    choiceOutcomes: [{ choicePointId: 'choice-point.note', title: 'Share the note?', outcome: 'hide', summary: 'Share the note?: hide' }] },
]
const readerCatalog: Catalog = {
  ...catalog, revision: 'c'.repeat(40), commitSha: 'd'.repeat(40), draftSha: 'c'.repeat(40),
  records: [readerRecord('milestone', 'z-first', 'First chapter', { chronologyLayer: 0, fulfillment: { any_of: [[decision.id, opening.id]] } }),
    readerRecord('milestone', 'a-last', 'Last chapter', { chronologyLayer: 2, fulfillment: { any_of: [[ending.id]] } }),
    readerRecord('character', 'ada', 'Ada'), opening, decision, optionalBeat, ending, sharedScene, endingScene, unusedScene],
  routes: readerRoutes,
  files: [sharedScene, endingScene, unusedScene, opening, decision, optionalBeat, ending].map(record => ({ path: record.path, size: 200 })),
}
const sceneText = {
  [sharedScene.path]: '---\nschema: "0.1"\n---\n## Share variant\n\nShare prose.\n\n## Hide variant\n\nHide prose.\n\n<script>unsafe()</script>',
  [endingScene.path]: 'Ending prose.',
  [unusedScene.path]: 'Unplaced prose.',
}
function readerResponse(revision: string, paths: string[]): StoryScenes {
  return { revision, scenes: paths.map(path => ({ path, markdown: sceneText[path]! })) }
}

test('Read batches native route scenes in execution order, preserves all variants and inserts unwritten beats once', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  const requests: { threadId: string; revision: string; paths: string[] }[] = []
  const navigation: string[] = []
  const opened: string[] = [], focused: string[] = []
  const ui = (routeId?: string) => <QueryClientProvider client={client}><StoryReader threadId="thread" catalog={readerCatalog} routeId={routeId}
    onRouteChange={id => navigation.push(id)} onOpenFile={record => opened.push(record.id)} onFocusGraph={record => focused.push(record.id)}
    loadScenes={async request => { requests.push(request); return readerResponse(request.revision, request.paths) }} /></QueryClientProvider>
  try {
    const view = render(ui())
    await screen.findByText('Ending prose.')
    assert.deepEqual(requests, [{ threadId: 'thread', revision: readerCatalog.revision, paths: [sharedScene.path, endingScene.path] }])
    assert.deepEqual(screen.getAllByRole('heading', { level: 2 }).map(h => h.textContent), ['First chapter', 'Share variant', 'Hide variant', 'Last chapter'])
    assert.deepEqual(screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent), ['Shared scene', 'Optional encounter', 'Ending scene'])
    assert.equal(screen.getAllByText('Share prose.').length, 1)
    assert.ok(screen.getByText('Hide prose.'))
    assert.ok(screen.getByText('Decision: choose/share'))
    assert.equal(screen.queryByText(/start\/only/), null)
    assert.equal(screen.queryByText(/schema:/), null)
    assert.equal(screen.queryByText(/unsafe/), null)
    assert.ok(screen.getByText('Ada'))
    assert.ok(screen.getByText('Ada learns the truth.'))
    assert.ok(screen.getByText('Unwritten Event'))
    assert.ok(screen.getByText('draft'))
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Open in Files: Shared scene' }))
    await user.click(screen.getByRole('button', { name: 'Focus in Graph: Optional encounter' }))
    assert.deepEqual(opened, [sharedScene.id])
    assert.deepEqual(focused, [optionalBeat.id])
    await user.click(screen.getByRole('combobox', { name: 'Reading route' }))
    assert.ok(await screen.findByRole('option', { name: /share.*Includes Optional encounter.*42 words/ }))
    await user.click(screen.getByRole('option', { name: /hide.*Skips Optional encounter/ }))
    assert.deepEqual(navigation, [readerRoutes[1]!.id])
    view.rerender(ui(navigation[0]))
    await screen.findByText('Decision: choose/hide')
    assert.equal(screen.queryByText('Unwritten Event'), null)
    assert.ok(screen.getByText('Share prose.'))
    assert.equal(requests.length, 1, 'routes with identical ordered files reuse the revision batch')
    await user.click(screen.getByRole('combobox', { name: 'Reading route' }))
    await user.click(await screen.findByRole('option', { name: /Full Chronological Sequence/ }))
    assert.equal(navigation[1], 'full')
    view.rerender(ui('full'))
    await screen.findByText('Unplaced prose.')
    assert.deepEqual(requests[1]?.paths, [sharedScene.path, endingScene.path, unusedScene.path])
    assert.equal(screen.queryByLabelText('Active branches'), null)
    assert.ok(screen.getByText('Unwritten Event'))
  } finally { cleanup(); client.clear() }
})

test('Read uses each witnessed execution order rather than the catalog order and rejects mismatched scene revisions', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  // Two independent Events share a native layer, but the witnessed execution
  // of the second route visits them in reverse order.
  const first = { ...opening, chronologyLayer: 0 }
  const second = { ...ending, chronologyLayer: 0 }
  const a = { ...sharedScene, events: [first.id] }
  const b = { ...endingScene, events: [second.id] }
  const routes = readerRoutes.map((route, index) => ({
    ...route, completedEvents: index ? [second.id, first.id] : [first.id, second.id],
    authoredContentIds: index ? [b.id, a.id] : [a.id, b.id], chosenBranches: [], milestones: [],
  }))
  const native = { ...readerCatalog, records: [first, second, a, b], routes }
  const requests: string[][] = []
  let wrongRevision = true
  const ui = (routeId: string) => <QueryClientProvider client={client}><StoryReader threadId="thread" catalog={native} routeId={routeId}
    onRouteChange={() => {}} onOpenFile={() => {}} onFocusGraph={() => {}}
    loadScenes={async request => {
      requests.push(request.paths)
      return readerResponse(wrongRevision ? 'f'.repeat(40) : request.revision, request.paths)
    }} /></QueryClientProvider>
  try {
    const view = render(ui(routes[0]!.id))
    await screen.findByText(/Unable to load scenes for this revision/)
    assert.equal(screen.queryByText('Share prose.'), null)
    wrongRevision = false
    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByText('Ending prose.')
    assert.deepEqual(screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent), ['Shared scene', 'Ending scene'])
    view.rerender(ui(routes[1]!.id))
    await screen.findByText('Ending prose.')
    assert.deepEqual(screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent), ['Ending scene', 'Shared scene'])
    assert.deepEqual(requests, [[a.path, b.path], [a.path, b.path], [b.path, a.path]])
  } finally { cleanup(); client.clear() }
})

test('Read places a Milestone heading before prose spanning its earlier Events', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  const milestone = readerRecord('milestone', 'decision', 'Decide what to do', { chronologyLayer: 1, fulfillment: { any_of: [[decision.id]] } })
  const native: Catalog = { ...readerCatalog, records: [milestone, opening, decision, sharedScene],
    routes: [{ ...readerRoutes[0]!, completedEvents: [opening.id, decision.id], authoredContentIds: [sharedScene.id],
      milestones: [{ milestoneId: milestone.id, alternative: 0, events: [decision.id] }] }] }
  try {
    render(<QueryClientProvider client={client}><StoryReader threadId="thread" catalog={native}
      onRouteChange={() => {}} onOpenFile={() => {}} onFocusGraph={() => {}}
      loadScenes={async request => readerResponse(request.revision, request.paths)} /></QueryClientProvider>)
    await screen.findByText('Share prose.')
    const heading = screen.getByRole('heading', { name: milestone.title })
    assert.ok(heading.parentElement?.contains(screen.getByText('Share prose.')))
    assert.equal(screen.queryByRole('heading', { name: 'Other Events' }), null)
  } finally { cleanup(); client.clear() }
})

test('Read defaults partial drafts to the full sequence and visibly falls back from stale routes', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  const partial = { ...readerCatalog, routes: [], records: readerCatalog.records.filter(r => r.id !== sharedScene.id && r.id !== unusedScene.id) }
  const requests: string[][] = []
  try {
    render(<QueryClientProvider client={client}><StoryReader threadId="thread" catalog={partial} routeId={readerRoutes[0]!.id}
      onRouteChange={() => {}} onOpenFile={() => {}} onFocusGraph={() => {}}
      loadScenes={async request => { requests.push(request.paths); return readerResponse(request.revision, request.paths) }} /></QueryClientProvider>)
    await screen.findByText('Ending prose.')
    assert.match(screen.getByRole('combobox', { name: 'Reading route' }).textContent!, /Full Chronological Sequence/)
    assert.ok(screen.getByText(/This reading route is no longer available/))
    assert.ok(screen.getByText(/No witnessed Story routes yet/))
    assert.deepEqual(screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent), ['Opening', 'Decision', 'Optional encounter', 'Ending scene'])
    assert.deepEqual(requests, [[endingScene.path]])
  } finally { cleanup(); client.clear() }
})

test('Read cross-links preserve an explicitly pinned draft revision and never load live scenes', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } })
  const current = { ...readerCatalog, revision: 'e'.repeat(40), draftSha: null }
  const paths = [sharedScene.path, endingScene.path]
  client.setQueryData(['story-catalog', 'thread'], current)
  client.setQueryData(['story-catalog-revision', 'thread', readerCatalog.revision], readerCatalog)
  client.setQueryData(['story-scenes', 'thread', readerCatalog.revision, paths], readerResponse(readerCatalog.revision, paths))
  const entries: InspectorSearch[] = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(null, { status: 401 })
  try {
    const search: InspectorSearch = { tab: 'read', route: readerRoutes[0]!.id, rev: readerCatalog.revision }
    render(<QueryClientProvider client={client}><ConnectedInspector threadId="thread" navigation={{
      search, invalid: [], push: next => entries.push(next),
    }} /></QueryClientProvider>)
    await screen.findByText('Share prose.')
    assert.ok(screen.getByLabelText('Staged draft · ' + readerCatalog.revision.slice(0, 8)))
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Open in Files: Shared scene' }))
    await user.click(screen.getByRole('button', { name: 'Focus in Graph: Opening' }))
    assert.deepEqual(entries, [
      { tab: 'files', file: sharedScene.path, record: sharedScene.id, rev: readerCatalog.revision },
      { tab: 'graph', record: opening.id, rev: readerCatalog.revision },
    ])
    assert.equal(client.getQueryData(['story-scenes', 'thread', current.revision, paths]), undefined)
  } finally { cleanup(); client.clear(); globalThis.fetch = originalFetch }
})

test('Outline nests native chronological records, keeps concurrent catalog order, and separates planned Milestones', () => {
  const record = (type: string, name: string, fields: Partial<Catalog['records'][number]> = {}) =>
    ({ id: type + '.' + name, type, title: name, path: type + '/' + name + '.md', status: 'draft', ...fields })
  const native = { ...catalog, records: [
    record('arc', 'Arc'),
    record('milestone', 'Zulu', { arcs: ['arc.Arc'], chronologyLayer: 0, fulfillment: { any_of: [['event.Zulu', 'event.Alpha']] } }),
    record('milestone', 'Alpha', { arcs: ['arc.Arc'], chronologyLayer: 0 }),
    record('milestone', 'Planned', { arcs: ['arc.Arc'], chronologyLayer: null }),
    record('event', 'Zulu', { arcs: ['arc.Arc'], chronologyLayer: 0 }),
    record('event', 'Alpha', { arcs: ['arc.Arc'], chronologyLayer: 0 }),
    record('authored-content', 'Scene', { events: ['event.Zulu'], chronologyLayer: 0 }),
    record('character', 'Ada'),
  ] }
  render(<Outline catalog={native} highlights={{}} open={() => {}} />)
  const progression = screen.getByRole('region', { name: 'Chronological Progression' })
  const buttons = Array.from(progression.querySelectorAll('button')).map(b => b.textContent)
  assert.deepEqual(buttons.filter(t => /Zulu|Alpha|Scene/.test(t ?? '')), [
    'Zuludraft', 'Zuludraft', 'Scenedraft', 'Alphadraft', 'Alphadraft',
  ])
  assert.ok(screen.getByRole('region', { name: 'Unbound / Planned' }).textContent?.includes('Planned'))
  assert.ok(screen.getByRole('button', { name: /Ada/ }))
})

test('Outline preserves native Event order when Milestones overlap or skip intervening Events', () => {
  const arc = readerRecord('arc', 'arc', 'Arc')
  const a = { ...opening, arcs: [arc.id] }
  const b = { ...decision, arcs: [arc.id] }
  const c = { ...optionalBeat, arcs: [arc.id] }
  const d = { ...ending, arcs: [arc.id] }
  const first = readerRecord('milestone', 'first', 'First milestone', { arcs: [arc.id], chronologyLayer: 0, fulfillment: { any_of: [[a.id, d.id]] } })
  const second = readerRecord('milestone', 'second', 'Second milestone', { arcs: [arc.id], chronologyLayer: 1, fulfillment: { any_of: [[c.id, d.id]] } })
  const native = { ...catalog, records: [arc, first, second, a, b, c, d, sharedScene] }
  render(<Outline catalog={native} highlights={{}} open={() => {}} />)
  const region = screen.getByRole('region', { name: 'Chronological Progression' })
  const buttons = Array.from(region.querySelectorAll('button')).map(b => b.textContent)
  assert.deepEqual(buttons.filter(t => [a, b, c, d].some(e => t === e.title + 'draft')), [a, b, c, d].map(e => e.title + 'draft'))
  assert.ok(buttons.indexOf(first.title + 'draft') < buttons.indexOf(second.title + 'draft'))
  assert.ok(screen.getByText('Milestones: First milestone · Second milestone'))
})

test('Files keeps a breadcrumb and independently collapsible tree and hides YAML until requested', async () => {
  const user = userEvent.setup()
  render(<Explorer files={catalog.files} selected="milestones/one.md" select={() => {}}
    markdown={'---\nid: milestone.one\n---\n# Heading'} />)
  assert.ok(screen.getByRole('navigation', { name: 'File breadcrumb' }))
  const yaml = screen.getByRole('button', { name: 'YAML frontmatter' })
  assert.equal(yaml.getAttribute('aria-expanded'), 'false')
  await user.click(yaml)
  assert.equal(yaml.getAttribute('aria-expanded'), 'true')
  await user.click(screen.getByRole('button', { name: 'Hide file tree' }))
  assert.equal(screen.queryByRole('button', { name: /text\.md/ }), null)
  assert.ok(screen.getByRole('heading', { name: 'Heading' }))
})
