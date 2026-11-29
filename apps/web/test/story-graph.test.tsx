import assert from 'node:assert/strict'
import { after, afterEach, test } from 'node:test'
import { JSDOM } from 'jsdom'
import type { Catalog, GraphScope, StoryGraph, StoryRecord } from '../src/lib/story-inspector'
import {
  defaultStoryGraphPreferences,
  parseStoryGraphPreferences,
  projectStoryGraphView,
  readStoryGraphPreferences,
  resolveGraphCameraAction,
  saveStoryGraphPreferences,
  selectDefaultGraphFocus,
} from '../src/lib/story-graph-preferences'

const dom = new JSDOM('<!doctype html><html><body class="dark"></body></html>', { url: 'http://localhost', pretendToBeVisual: true })
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
class DOMMatrixStub {
  m41 = 0
  m42 = 0
  a = 1
  d = 1
  constructor(init?: string | number[]) {
    if (Array.isArray(init) && init.length >= 6) {
      this.a = init[0] ?? 1
      this.d = init[3] ?? 1
      this.m41 = init[4] ?? 0
      this.m42 = init[5] ?? 0
    }
  }
}
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  localStorage: dom.window.localStorage,
  HTMLElement: dom.window.HTMLElement,
  SVGElement: dom.window.SVGElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  MouseEvent: dom.window.MouseEvent,
  MutationObserver: dom.window.MutationObserver,
  ResizeObserver: ResizeObserverStub,
  DOMMatrix: DOMMatrixStub,
  DOMMatrixReadOnly: DOMMatrixStub,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
})

const { StoryRelationshipGraph, GraphRequestError } = await import('../src/components/story-relationship-graph')
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
const { render, cleanup, screen, waitFor, fireEvent } = await import('@testing-library/react')
const { default: userEvent } = await import('@testing-library/user-event')

afterEach(() => {
  cleanup()
  window.localStorage.clear()
})
after(() => dom.window.close())

const rev1 = 'a'.repeat(40)
const rev2 = 'b'.repeat(40)

function makeRecord(id: string, type: string, title = id): StoryRecord {
  return { id, type, title, status: 'draft', path: `${type}s/${id.split('.').pop()}.md` }
}

function makeCatalog(records: StoryRecord[], overrides: Partial<Catalog> = {}): Catalog {
  return {
    revision: rev1,
    commitSha: rev1,
    draftSha: null,
    valid: true,
    records,
    files: records.map(r => ({ path: r.path, size: 100 })),
    diagnostics: [],
    readiness: {},
    approvedReadiness: {},
    totalWordCount: 100,
    routes: [],
    stagedPaths: [],
    verifiedPaths: [],
    milestoneIds: [],
    ...overrides,
  }
}

test('selectDefaultGraphFocus applies deterministic priority with alphabetical id tie-breakers', () => {
  assert.equal(selectDefaultGraphFocus([]), null)

  const baseRecords = [
    makeRecord('character.zoe', 'character', 'Zoe'),
    makeRecord('character.ada', 'character', 'Ada'),
    makeRecord('arc.second', 'arc', 'Second Arc'),
    makeRecord('arc.first', 'arc', 'First Arc'),
    makeRecord('creative-direction.z-dir', 'creative-direction', 'Z Dir'),
    makeRecord('creative-direction.a-dir', 'creative-direction', 'A Dir'),
    makeRecord('milestone.z-ms', 'milestone', 'Z Milestone'),
    makeRecord('milestone.a-ms', 'milestone', 'A Milestone'),
  ]

  // 1. Active working Milestone wins, breaking ties alphabetically by id
  assert.equal(selectDefaultGraphFocus(baseRecords, ['milestone.z-ms', 'milestone.a-ms']), 'milestone.a-ms')
  // 2. Creative Direction wins when no active working milestone
  assert.equal(selectDefaultGraphFocus(baseRecords, []), 'creative-direction.a-dir')
  // 3. First Arc wins when no Creative Direction
  assert.equal(selectDefaultGraphFocus(baseRecords.filter(r => r.type !== 'creative-direction')), 'arc.first')
  // 4. First canonical record alphabetically by id when no Arc or Creative Direction
  assert.equal(selectDefaultGraphFocus([makeRecord('event.b', 'event'), makeRecord('character.a', 'character')]), 'character.a')
})

test('projectStoryGraphView enforces filter, connected-only, outer-ring collapse, and cap precedence while always retaining selectedId', () => {
  const focus = makeRecord('milestone.focus', 'milestone', 'Focus')
  const directChar = makeRecord('character.ada', 'character', 'Ada')
  const directEvent = makeRecord('event.dock', 'event', 'Dock')
  const outerChar = makeRecord('character.neri', 'character', 'Neri')
  const isolatedChar = makeRecord('character.isolated', 'character', 'Isolated')
  const extraOuter = Array.from({ length: 20 }, (_, i) => makeRecord(`event.extra-${String(i).padStart(2, '0')}`, 'event', `Extra ${i}`))

  const graph: StoryGraph = {
    revision: rev1,
    selectedId: focus.id,
    scope: 'related',
    maxFiles: 128,
    records: [focus, directChar, directEvent, outerChar, isolatedChar, ...extraOuter],
    edges: [
      { source: focus.id, target: directEvent.id, code: 'milestone-realization' },
      { source: focus.id, target: directChar.id, code: 'arc-membership' },
      { source: directEvent.id, target: outerChar.id, code: 'event-state-reference' },
      ...extraOuter.map(e => ({ source: directEvent.id, target: e.id, code: 'declared-prerequisite' })),
    ],
  }

  // Record type filter retains selectedId even though its type ('milestone') does not match 'character'
  const byType = projectStoryGraphView(graph, { type: 'character', connectedOnly: false, collapseOuter: false, limit: 40 })
  assert.deepEqual(byType.records.map(r => r.record.id), ['milestone.focus', 'character.ada', 'character.neri', 'character.isolated'])
  // Edges strictly between visible nodes only (outerChar -> directEvent excluded because directEvent filtered out)
  assert.deepEqual(byType.edges, [{ source: focus.id, target: directChar.id, code: 'arc-membership' }])

  // Connected-only drops isolatedChar (0 incident edges) while retaining selectedId
  const connected = projectStoryGraphView(graph, { type: 'character', connectedOnly: true, collapseOuter: false, limit: 40 })
  assert.deepEqual(connected.records.map(r => r.record.id), ['milestone.focus', 'character.ada', 'character.neri'])

  // Collapse outer ring drops BFS distance >= 2 (outerChar at depth 2) while keeping direct neighbors (depth 1) and selectedId (depth 0)
  const collapsed = projectStoryGraphView(graph, { type: 'character', connectedOnly: true, collapseOuter: true, limit: 40 })
  assert.deepEqual(collapsed.records.map(r => r.record.id), ['milestone.focus', 'character.ada'])
  assert.equal(collapsed.collapsedCount, 1)

  // Node cap of 16 always retains selectedId first and tracks hiddenCount
  const capped = projectStoryGraphView(graph, { type: 'all', connectedOnly: false, collapseOuter: false, limit: 16 })
  assert.equal(capped.records.length, 16)
  assert.equal(capped.records[0]!.record.id, focus.id)
  assert.equal(capped.hiddenCount, graph.records.length - 16)
})

test('story graph preferences validate malformed input and isolate persistence per (storyId, threadId)', () => {
  assert.deepEqual(parseStoryGraphPreferences(null), defaultStoryGraphPreferences)
  assert.deepEqual(parseStoryGraphPreferences('not-json'), defaultStoryGraphPreferences)
  assert.deepEqual(parseStoryGraphPreferences('[]'), defaultStoryGraphPreferences)
  assert.deepEqual(
    parseStoryGraphPreferences(JSON.stringify({
      scope: 'bogus',
      type: 123,
      limit: 999,
      connectedOnly: 'yes',
      collapseOuter: false,
      followActivity: true,
      viewport: { x: 10, y: NaN, zoom: 1 },
    })),
    { ...defaultStoryGraphPreferences, collapseOuter: false, followActivity: true, viewport: null },
  )
  assert.equal(
    parseStoryGraphPreferences(JSON.stringify({ viewport: { x: 1, y: 2, zoom: 5 } })).viewport,
    null,
  )

  saveStoryGraphPreferences('story-1', 'thread-a', {
    scope: 'related',
    type: 'character',
    limit: 40,
    connectedOnly: true,
    collapseOuter: false,
    followActivity: true,
    viewport: { x: 120, y: -40, zoom: 1.25 },
  })
  saveStoryGraphPreferences('story-1', 'thread-b', {
    scope: 'focused',
    limit: 80,
    viewport: { x: -10, y: 15, zoom: 0.8 },
  })

  const prefsA = readStoryGraphPreferences('story-1', 'thread-a')
  const prefsB = readStoryGraphPreferences('story-1', 'thread-b')
  assert.equal(prefsA.scope, 'related')
  assert.equal(prefsA.type, 'character')
  assert.equal(prefsA.limit, 40)
  assert.equal(prefsA.connectedOnly, true)
  assert.equal(prefsA.collapseOuter, false)
  assert.equal(prefsA.followActivity, true)
  assert.deepEqual(prefsA.viewport, { x: 120, y: -40, zoom: 1.25 })

  assert.equal(prefsB.scope, 'focused')
  assert.equal(prefsB.limit, 80)
  assert.deepEqual(prefsB.viewport, { x: -10, y: 15, zoom: 0.8 })
})

test('resolveGraphCameraAction enforces precedence: focusToken > Follow activity > saved viewport > initial fitView', () => {
  const visible = new Set(['a', 'b', 'c'])

  // 1. Explicit one-shot focusToken overrides Follow activity AND saved viewport
  assert.deepEqual(
    resolveGraphCameraAction({
      visibleNodeIds: visible,
      focusRequest: { recordId: 'b', token: 3 },
      handledFocusToken: 2,
      followActivity: true,
      activeHighlightIds: ['c'],
      lastFollowedKey: '',
      hasSavedViewport: true,
      initialCameraSettled: true,
    }),
    { kind: 'focus-node', nodeId: 'b', token: 3 },
  )

  // Pending focusToken for a not-yet-loaded node blocks lower-priority moves
  assert.deepEqual(
    resolveGraphCameraAction({
      visibleNodeIds: visible,
      focusRequest: { recordId: 'not-loaded-yet', token: 4 },
      handledFocusToken: 3,
      followActivity: true,
      activeHighlightIds: ['c'],
      lastFollowedKey: '',
      hasSavedViewport: false,
      initialCameraSettled: false,
    }),
    { kind: 'none' },
  )

  // 2. Once focusToken is handled, opt-in Follow activity overrides saved viewport
  assert.deepEqual(
    resolveGraphCameraAction({
      visibleNodeIds: visible,
      focusRequest: { recordId: 'b', token: 3 },
      handledFocusToken: 3,
      followActivity: true,
      activeHighlightIds: ['c', 'a'],
      lastFollowedKey: '',
      hasSavedViewport: true,
      initialCameraSettled: true,
    }),
    { kind: 'follow-activity', nodeIds: ['a', 'c'], key: 'a|c' },
  )

  // When Follow activity is OFF, live highlights NEVER shift the camera
  assert.deepEqual(
    resolveGraphCameraAction({
      visibleNodeIds: visible,
      focusRequest: null,
      handledFocusToken: null,
      followActivity: false,
      activeHighlightIds: ['c'],
      lastFollowedKey: '',
      hasSavedViewport: true,
      initialCameraSettled: false,
    }),
    { kind: 'none' },
  )

  // 3. Saved viewport suppresses initial fitView
  assert.deepEqual(
    resolveGraphCameraAction({
      visibleNodeIds: visible,
      focusRequest: null,
      handledFocusToken: null,
      followActivity: false,
      activeHighlightIds: [],
      lastFollowedKey: '',
      hasSavedViewport: true,
      initialCameraSettled: false,
    }),
    { kind: 'none' },
  )

  // 4. Initial fitView runs once when no focusToken, Follow activity, or saved viewport exists
  assert.deepEqual(
    resolveGraphCameraAction({
      visibleNodeIds: visible,
      focusRequest: null,
      handledFocusToken: null,
      followActivity: false,
      activeHighlightIds: [],
      lastFollowedKey: '',
      hasSavedViewport: false,
      initialCameraSettled: false,
    }),
    { kind: 'initial-fit' },
  )
  assert.deepEqual(
    resolveGraphCameraAction({
      visibleNodeIds: visible,
      focusRequest: null,
      handledFocusToken: null,
      followActivity: false,
      activeHighlightIds: [],
      lastFollowedKey: '',
      hasSavedViewport: false,
      initialCameraSettled: true,
    }),
    { kind: 'none' },
  )
})

test('StoryRelationshipGraph supports node inspection, incident edge highlighting, Open in Explorer, Focus neighborhood, live overlays, stale-response discard, and truncated focused recovery', async () => {
  const user = userEvent.setup()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  const rMilestone = makeRecord('milestone.note', 'milestone', 'Note Decided')
  const rEvent = makeRecord('event.share', 'event', 'Share Note')
  const rChar = makeRecord('character.ada', 'character', 'Ada')
  const catalog = makeCatalog([rMilestone, rEvent, rChar])

  const calls: { threadId: string; id: string; scope: GraphScope; revision?: string }[] = []
  const opened: StoryRecord[] = []

  // Controlled deferred response to test stale-response discard on revision change
  let resolveSlowRev1!: (g: StoryGraph) => void
  let slowMode = false
  let failFocusedTruncated = false

  const fetchGraph = async (params: { threadId: string; id: string; scope: GraphScope; revision?: string }): Promise<StoryGraph> => {
    calls.push(params)
    if (failFocusedTruncated && params.id === rMilestone.id && params.scope === 'focused') {
      throw new GraphRequestError('Native Context Manifest was truncated. Choose another record to inspect its neighborhood.', 409)
    }
    const graph: StoryGraph = {
      revision: params.revision ?? rev1,
      selectedId: params.id,
      scope: params.scope,
      maxFiles: 128,
      records: [rMilestone, rEvent, rChar],
      edges: [
        { source: rMilestone.id, target: rEvent.id, code: 'milestone-realization' },
        { source: rEvent.id, target: rChar.id, code: 'declared-prerequisite' },
      ],
    }
    if (slowMode && params.revision === rev1) {
      return new Promise<StoryGraph>(resolve => { resolveSlowRev1 = resolve })
    }
    return graph
  }

  // Empty Story shows clear empty state without calling fetchGraph
  const emptyView = render(
    <QueryClientProvider client={client}>
      <StoryRelationshipGraph storyId="s1" threadId="t1" catalog={makeCatalog([])} highlights={{}} onOpenInExplorer={() => {}} fetchGraph={fetchGraph} />
    </QueryClientProvider>,
  )
  await screen.findByText('No canonical Story records yet')
  assert.equal(calls.length, 0)
  emptyView.unmount()

  // Populate saved preferences for (s1, t1) before mount to ensure hydration before React Flow mounts
  saveStoryGraphPreferences('s1', 't1', {
    scope: 'focused',
    collapseOuter: false,
    viewport: { x: 42, y: 18, zoom: 1.1 },
  })

  const ui = (props: Partial<Parameters<typeof StoryRelationshipGraph>[0]> = {}) => (
    <QueryClientProvider client={client}>
      <StoryRelationshipGraph
        storyId="s1"
        threadId="t1"
        catalog={catalog}
        highlights={{}}
        onOpenInExplorer={r => opened.push(r)}
        fetchGraph={fetchGraph}
        {...props}
      />
    </QueryClientProvider>
  )

  const view = render(ui())
  // Default auto-focus picks character.ada (first alphabetically when no milestone/creative-direction/arc? No, there's no active milestone/cd/arc, so alphabetically character.ada)
  await screen.findByText(/3 visible records · 2 native links/)
  assert.equal(calls[0]?.id, 'character.ada')
  assert.equal(calls[0]?.scope, 'focused')
  // Saved viewport must remain intact (not overwritten by initial mount)
  assert.deepEqual(readStoryGraphPreferences('s1', 't1').viewport, { x: 42, y: 18, zoom: 1.1 })

  // Click a node -> shows compact inspection bar with Open in Explorer and Focus neighborhood, without re-querying
  const callsBeforeClick = calls.length
  const eventNode = document.querySelector('.react-flow__node[data-id="event.share"]') as HTMLElement
  assert.ok(eventNode, 'Expected rendered React Flow node for event.share')
  fireEvent.click(eventNode)
  await screen.findByLabelText('Selected Graph record')
  assert.equal(calls.length, callsBeforeClick)
  assert.ok(screen.getByText(/2 incident links/))

  // Open in Explorer calls callback with the clicked record
  await user.click(screen.getByRole('button', { name: 'Open in Explorer' }))
  assert.deepEqual(opened.map(r => r.id), ['event.share'])

  // Focus neighborhood re-queries native context centered on event.share
  await user.click(screen.getByRole('button', { name: 'Focus neighborhood' }))
  await waitFor(() => assert.ok(calls.some(c => c.id === 'event.share' && c.scope === 'focused')))

  // Live SSE & Trace highlights update node badges/classes without altering viewport, topology, or triggering re-fetch
  const callsBeforeHighlights = calls.length
  view.rerender(ui({
    highlights: { 'event.share': 'staged', 'milestone.note': 'working' },
    traceHighlight: { threadId: 't1', paths: [rChar.path], pinned: true },
  }))
  await screen.findByText('staged')
  await screen.findByText('working')
  await screen.findByText('Pinned trace')
  assert.equal(calls.length, callsBeforeHighlights)
  assert.deepEqual(readStoryGraphPreferences('s1', 't1').viewport, { x: 42, y: 18, zoom: 1.1 })

  // Stale response discard: trigger slow request on rev1, immediately advance catalog to rev2, resolve old rev1 late
  slowMode = true
  client.clear()
  view.rerender(ui({ catalog: makeCatalog([rMilestone, rEvent, rChar], { revision: rev1, commitSha: rev1 }), selectedRecordId: 'milestone.note' }))
  await waitFor(() => assert.ok(typeof resolveSlowRev1 === 'function'))
  const rev2Catalog = makeCatalog(
    [{ ...rMilestone, title: 'Updated Note Rev2' }, rEvent, rChar],
    { revision: rev2, commitSha: rev2 },
  )
  slowMode = false
  view.rerender(ui({ catalog: rev2Catalog }))
  await screen.findByText(/3 visible records · 2 native links/)
  // Resolve stale rev1 response late with mismatched title — must NOT overwrite rev2 view
  resolveSlowRev1({
    revision: rev1,
    selectedId: 'milestone.note',
    scope: 'focused',
    maxFiles: 128,
    records: [{ ...rMilestone, title: 'STALE REV1 TITLE' }],
    edges: [],
  })
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(screen.queryByText('STALE REV1 TITLE'), null)

  // Truncated focused manifest (409) offers recoverable record picker even when focused truncates
  failFocusedTruncated = true
  client.clear()
  view.rerender(ui({
    catalog: makeCatalog([rMilestone, rEvent, rChar], { revision: rev1, commitSha: rev1, milestoneIds: [rMilestone.id] }),
    focusRequest: { recordId: rMilestone.id, token: 99 },
  }))
  await screen.findByText(/Native Context Manifest was truncated/)
  // Recovery control "Select another record" must be rendered even in focused scope
  assert.ok(screen.getByRole('combobox', { name: 'Select another record' }))
  assert.ok(screen.getByRole('button', { name: 'Retry' }))

  client.clear()
})

test('StoryRelationshipGraph handles double-click focus, per-(storyId, threadId) persistence across Thread switches and remounts, and related truncation recovery', async () => {
  const user = userEvent.setup()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  const rArc = makeRecord('arc.main', 'arc', 'Main Arc')
  const rChar = makeRecord('character.ada', 'character', 'Ada')
  const rEvent = makeRecord('event.dock', 'event', 'Dock')
  const catalog = makeCatalog([rArc, rChar, rEvent])

  const calls: { threadId: string; id: string; scope: GraphScope }[] = []
  let resolveThreadA!: (g: StoryGraph) => void
  let delayThreadA = false

  const fetchGraph = async (params: { threadId: string; id: string; scope: GraphScope; revision?: string }): Promise<StoryGraph> => {
    calls.push({ threadId: params.threadId, id: params.id, scope: params.scope })
    if (params.threadId === 't-trunc' && params.scope === 'related') {
      throw new GraphRequestError('Native Context Manifest was truncated. Switch to Focused scope or choose another record.', 409)
    }
    const graph: StoryGraph = {
      revision: params.revision ?? rev1,
      selectedId: params.id,
      scope: params.scope,
      maxFiles: 128,
      records: [rArc, rChar, rEvent],
      edges: [
        { source: rArc.id, target: rEvent.id, code: 'arc-membership' },
        { source: rEvent.id, target: rChar.id, code: 'declared-prerequisite' },
      ],
    }
    if (delayThreadA && params.threadId === 'thread-a') {
      return new Promise<StoryGraph>(resolve => { resolveThreadA = resolve })
    }
    return graph
  }

  saveStoryGraphPreferences('story-x', 'thread-a', { scope: 'related', collapseOuter: false, viewport: { x: 100, y: 50, zoom: 1.2 } })
  saveStoryGraphPreferences('story-x', 'thread-b', { scope: 'focused', collapseOuter: false, viewport: { x: -30, y: 12, zoom: 0.75 } })

  delayThreadA = true
  const view = render(
    <QueryClientProvider client={client}>
      <StoryRelationshipGraph storyId="story-x" threadId="thread-a" catalog={catalog} highlights={{}} onOpenInExplorer={() => {}} fetchGraph={fetchGraph} />
    </QueryClientProvider>,
  )
  await waitFor(() => assert.ok(typeof resolveThreadA === 'function'))
  assert.equal(calls[0]?.threadId, 'thread-a')
  assert.equal(calls[0]?.scope, 'related')

  // Switch to thread-b before thread-a resolves
  view.rerender(
    <QueryClientProvider client={client}>
      <StoryRelationshipGraph storyId="story-x" threadId="thread-b" catalog={catalog} highlights={{}} onOpenInExplorer={() => {}} fetchGraph={fetchGraph} />
    </QueryClientProvider>,
  )
  await screen.findByText(/3 visible records · 2 native links/)
  assert.ok(calls.some(c => c.threadId === 'thread-b' && c.scope === 'focused'))

  // Late response from thread-a must be discarded
  resolveThreadA({
    revision: rev1,
    selectedId: rArc.id,
    scope: 'related',
    maxFiles: 128,
    records: [{ ...rArc, title: 'STALE THREAD A' }],
    edges: [],
  })
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(screen.queryByText('STALE THREAD A'), null)

  // Double-clicking a node re-queries native context centered on that node
  const charNode = document.querySelector('.react-flow__node[data-id="character.ada"]') as HTMLElement
  assert.ok(charNode)
  fireEvent.doubleClick(charNode)
  await waitFor(() => assert.ok(calls.some(c => c.threadId === 'thread-b' && c.id === 'character.ada')))

  // Saved viewports for both threads remain intact across switches and remounts
  assert.deepEqual(readStoryGraphPreferences('story-x', 'thread-a').viewport, { x: 100, y: 50, zoom: 1.2 })
  assert.deepEqual(readStoryGraphPreferences('story-x', 'thread-b').viewport, { x: -30, y: 12, zoom: 0.75 })

  // Truncated related manifest offers "Switch to Focused scope" and recovers cleanly
  saveStoryGraphPreferences('story-x', 't-trunc', { scope: 'related' })
  view.rerender(
    <QueryClientProvider client={client}>
      <StoryRelationshipGraph storyId="story-x" threadId="t-trunc" catalog={catalog} highlights={{}} onOpenInExplorer={() => {}} fetchGraph={fetchGraph} />
    </QueryClientProvider>,
  )
  const switchBtn = await screen.findByRole('button', { name: 'Switch to Focused scope' })
  await user.click(switchBtn)
  await screen.findByText(/2 visible records · 1 native links|3 visible records · 2 native links/)

  client.clear()
})

test('StoryRelationshipGraph preserves saved viewport across tab remounts and mobile reveal, and discards stale id and scope responses', async () => {
  const user = userEvent.setup()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  const rArc = makeRecord('arc.main', 'arc', 'Main Arc')
  const rEvent = makeRecord('event.dock', 'event', 'Dock')
  const rChar = makeRecord('character.ada', 'character', 'Ada')
  const catalog = makeCatalog([rArc, rEvent, rChar])

  const pending = new Map<string, (graph: StoryGraph) => void>()
  const fetchGraph = async (params: { threadId: string; id: string; scope: GraphScope; revision?: string }): Promise<StoryGraph> => {
    const key = `${params.id}:${params.scope}`
    if (pending.has('defer:' + key)) {
      pending.delete('defer:' + key)
      return new Promise<StoryGraph>(resolve => { pending.set(key, resolve) })
    }
    return {
      revision: params.revision ?? rev1,
      selectedId: params.id,
      scope: params.scope,
      maxFiles: 128,
      records: [rArc, rEvent, rChar],
      edges: [
        { source: rArc.id, target: rEvent.id, code: 'arc-membership' },
        { source: rEvent.id, target: rChar.id, code: 'declared-prerequisite' },
      ],
    }
  }

  saveStoryGraphPreferences('story-m', 'thread-m', {
    scope: 'focused',
    collapseOuter: false,
    viewport: { x: 77, y: -33, zoom: 1.4 },
  })

  // 1. Mount inside hidden mobile pane -> reveal -> unmount (tab switch) -> remount: saved viewport stays untouched
  const mobile = render(
    <div hidden data-testid="mobile-pane">
      <QueryClientProvider client={client}>
        <StoryRelationshipGraph storyId="story-m" threadId="thread-m" catalog={catalog} highlights={{}} onOpenInExplorer={() => {}} fetchGraph={fetchGraph} />
      </QueryClientProvider>
    </div>,
  )
  await screen.findByText(/3 visible records · 2 native links/)
  assert.deepEqual(readStoryGraphPreferences('story-m', 'thread-m').viewport, { x: 77, y: -33, zoom: 1.4 })

  // Reveal hidden mobile pane
  mobile.getByTestId('mobile-pane').removeAttribute('hidden')
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.deepEqual(readStoryGraphPreferences('story-m', 'thread-m').viewport, { x: 77, y: -33, zoom: 1.4 })

  // Unmount (simulate switching to another Inspector tab) and remount
  mobile.unmount()
  const remounted = render(
    <QueryClientProvider client={client}>
      <StoryRelationshipGraph storyId="story-m" threadId="thread-m" catalog={catalog} highlights={{}} onOpenInExplorer={() => {}} fetchGraph={fetchGraph} />
    </QueryClientProvider>,
  )
  await screen.findByText(/3 visible records · 2 native links/)
  assert.deepEqual(readStoryGraphPreferences('story-m', 'thread-m').viewport, { x: 77, y: -33, zoom: 1.4 })

  // 2. Stale `id` response discard: defer `character.ada:focused`, switch focus to `event.dock`, resolve `character.ada` late
  pending.set('defer:character.ada:focused', () => {})
  remounted.rerender(
    <QueryClientProvider client={client}>
      <StoryRelationshipGraph storyId="story-m" threadId="thread-m" catalog={catalog} highlights={{}} focusRequest={{ recordId: 'character.ada', token: 1 }} onOpenInExplorer={() => {}} fetchGraph={fetchGraph} />
    </QueryClientProvider>,
  )
  await waitFor(() => assert.ok(pending.has('character.ada:focused')))
  remounted.rerender(
    <QueryClientProvider client={client}>
      <StoryRelationshipGraph storyId="story-m" threadId="thread-m" catalog={catalog} highlights={{}} focusRequest={{ recordId: 'event.dock', token: 2 }} onOpenInExplorer={() => {}} fetchGraph={fetchGraph} />
    </QueryClientProvider>,
  )
  await screen.findByText(/3 visible records · 2 native links/)
  pending.get('character.ada:focused')!({
    revision: rev1, selectedId: 'character.ada', scope: 'focused', maxFiles: 128,
    records: [{ ...rChar, title: 'STALE ID RESPONSE' }], edges: [],
  })
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(screen.queryByText('STALE ID RESPONSE'), null)

  // 3. Stale `scope` response discard: defer `event.dock:related`, switch scope back to `focused`, resolve `related` late
  pending.set('defer:event.dock:related', () => {})
  await user.click(screen.getByRole('button', { name: /Graph controls/ }))
  await user.click(screen.getByRole('combobox', { name: 'Graph scope' }))
  await user.click(await screen.findByRole('option', { name: 'Related' }))
  await waitFor(() => assert.ok(pending.has('event.dock:related')))
  await user.click(screen.getByRole('combobox', { name: 'Graph scope' }))
  await user.click(await screen.findByRole('option', { name: 'Focused' }))
  await screen.findByText(/3 visible records · 2 native links/)
  pending.get('event.dock:related')!({
    revision: rev1, selectedId: 'event.dock', scope: 'related', maxFiles: 128,
    records: [{ ...rEvent, title: 'STALE SCOPE RESPONSE' }], edges: [],
  })
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(screen.queryByText('STALE SCOPE RESPONSE'), null)

  client.clear()
})

test('an explicit unavailable Graph target never silently focuses another record, and the author can choose a replacement', async () => {
  const user = userEvent.setup()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  const available = makeRecord('character.ada', 'character', 'Ada')
  const catalog = makeCatalog([available])
  const calls: string[] = []
  const fetchGraph = async (params: { id: string; scope: GraphScope; revision?: string }): Promise<StoryGraph> => {
    calls.push(params.id)
    return { revision: params.revision!, selectedId: params.id, scope: params.scope, maxFiles: 128, records: [available], edges: [] }
  }
  const ui = (recordId: string, token: number, selectedCatalog = catalog) =>
    <QueryClientProvider client={client}>
      <StoryRelationshipGraph storyId="story-missing" threadId="thread-missing" catalog={selectedCatalog} highlights={{}}
        focusRequest={{ recordId, token }} onOpenInExplorer={() => {}} fetchGraph={fetchGraph} />
    </QueryClientProvider>
  try {
    const view = render(ui('milestone.missing', 1))
    await screen.findByText(/Requested record milestone\.missing is not available/)
    assert.deepEqual(calls, [])
    await user.click(screen.getByRole('combobox', { name: 'Select another record' }))
    await user.click(await screen.findByRole('option', { name: 'Ada (character)' }))
    await screen.findByText(/1 visible records/)
    assert.deepEqual(calls, [available.id])
    view.rerender(ui('milestone.other', 2))
    await screen.findByText(/Requested record milestone\.other is not available/)
    assert.equal(screen.queryByText(/1 visible records/), null)
    assert.deepEqual(calls, [available.id])
    view.rerender(ui('milestone.empty', 3, makeCatalog([])))
    await screen.findByText(/Requested record milestone\.empty is not available/)
    assert.equal(screen.queryByRole('combobox', { name: 'Select another record' }), null)
  } finally { cleanup(); client.clear() }
})
