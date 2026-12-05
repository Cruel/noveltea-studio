import assert from 'node:assert/strict'
import { after, afterEach, test } from 'node:test'
import { JSDOM } from 'jsdom'
import type { ComponentProps } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost', pretendToBeVisual: true })
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element, Node: dom.window.Node, MutationObserver: dom.window.MutationObserver,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window), localStorage: dom.window.localStorage,
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
})
Object.defineProperty(window, 'matchMedia', { value: (query: string) => Object.assign(new dom.window.EventTarget(), { media: query, matches: false }) })
class FakeStream extends EventTarget {
  static current: FakeStream
  constructor(readonly url: string) { super(); FakeStream.current = this }
  onerror = null
  close() {}
  emit(name: string, data: unknown) { this.dispatchEvent(new MessageEvent(name, { data: JSON.stringify(data) })) }
}
Object.assign(globalThis, { EventSource: FakeStream })
const { render, cleanup, screen, within, waitFor, act } = await import('@testing-library/react')
const { default: userEvent } = await import('@testing-library/user-event')
const { createRootRoute, createRoute, createRouter, createMemoryHistory, RouterContextProvider } = await import('@tanstack/react-router')
const { WorkspaceRail } = await import('../src/components/workspace-rail')
const { OwnerActivity } = await import('../src/components/owner-activity')
const { TooltipProvider } = await import('../src/components/ui/tooltip')
afterEach(() => { cleanup(); localStorage.clear() })
after(() => dom.window.close())

type Props = ComponentProps<typeof WorkspaceRail>
type Catalog = NonNullable<Props['catalog']>
const story = (id: string, archivedAt: string | null = null): Catalog['stories'][number] => ({
  id, title: id, repositoryId: 'repo-' + id, storySubdir: '', sourceKind: 'managed', archivedAt, repositoryArchivedAt: null, effectivelyArchived: !!archivedAt,
})
const thread = (id: string, storyId: string, day: number, archivedAt: string | null = null, inherited = false): Catalog['threads'][number] => ({
  id, storyId, title: id, defaultMode: 'collaborative', parentThreadId: id === 'Fork' ? 'Idle' : null, archivedAt, effectivelyArchived: inherited || !!archivedAt,
  lastAccessedAt: '2026-12-' + String(day).padStart(2, '0') + 'T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z', createdAt: '2026-11-01T00:00:00.000Z',
})
const stamp = '2026-12-01T00:00:00.000Z'
const catalog: Catalog = {
  authMode: 'local', repositories: [], stories: [story('Harbor'), story('Forest'), story('Empty')],
  threads: [thread('Idle', 'Harbor', 5), thread('Fork', 'Forest', 2), thread('Paused', 'Forest', 1), thread('Running', 'Harbor', 3), thread('Older idle', 'Forest', 4)],
  archivedStories: [story('Retired', stamp)], archivedThreads: [thread('Inherited', 'Retired', 1, null, true), thread('Independent', 'Retired', 2, stamp), thread('Scratch', 'Harbor', 3, stamp)],
}

async function fixture(initial: Catalog = catalog) {
  const calls: unknown[] = []
  let value = initial
  let redraw: () => void = () => {}
  const client = new QueryClient()
  const { useState } = await import('react')
  function Rail() {
    const [, setVersion] = useState(0)
    redraw = () => setVersion(n => n + 1)
    return <WorkspaceRail catalog={value} storyId="Harbor" threadId="Idle" busy={false} close={() => {}} onNewStory={() => calls.push('new-story')}
      onAction={(action, target) => calls.push([action, target.id, target.storyId])} />
  }
  const root = createRootRoute({ component: Rail })
  const storyRoute = createRoute({ getParentRoute: () => root, path: '/stories/$storyId' })
  const threadRoute = createRoute({ getParentRoute: () => root, path: '/stories/$storyId/$threadId' })
  const router = createRouter({ routeTree: root.addChildren([storyRoute, threadRoute]), history: createMemoryHistory({ initialEntries: ['/stories/Harbor/Idle'] }) })
  await router.load()
  render(<QueryClientProvider client={client}><TooltipProvider><OwnerActivity ownerId="test"><RouterContextProvider router={router}><Rail /></RouterContextProvider></OwnerActivity></TooltipProvider></QueryClientProvider>)
  await screen.findByRole('region', { name: 'Active Threads' })
  return { calls, router, update: async (next: Catalog) => { value = next; await act(async () => redraw()) } }
}

const active = () => within(screen.getByRole('region', { name: 'Active Threads' }))
const stories = () => within(screen.getByRole('region', { name: 'Stories' }))
const archives = () => within(screen.getByRole('region', { name: 'Archived' }))
const order = () => active().getAllByRole('link').map(link => link.getAttribute('aria-label'))

test('owner SSE snapshot and deltas reorder all active Threads with Story context and fork ancestry', async () => {
  await fixture()
  assert.deepEqual(order(), ['Idle', 'Older idle', 'Running', 'Fork', 'Paused'])
  assert.equal(FakeStream.current.url, '/api/dashboard/stream')
  await act(async () => FakeStream.current.emit('activity_snapshot', { threads: [
    { threadId: 'Fork', storyId: 'Forest', status: 'interrupted' },
    { threadId: 'Paused', storyId: 'Forest', status: 'paused' },
    { threadId: 'Running', storyId: 'Harbor', status: 'active' },
  ] }))
  assert.deepEqual(order(), ['Fork', 'Paused', 'Running', 'Idle', 'Older idle'])
  const fork = active().getByRole('link', { name: 'Fork' })
  assert.match(fork.getAttribute('aria-description')!, /Forest.*Forked Thread.*Interrupted/)
  assert.ok(within(fork).getByText('Forest'))
  assert.ok(within(fork).getByTitle('Forked Thread'))
  assert.ok(fork.querySelector('[data-activity-status="interrupted"]'))
  await act(async () => FakeStream.current.emit('activity_update', { kind: 'remove', threadId: 'Fork' }))
  assert.deepEqual(order(), ['Paused', 'Running', 'Idle', 'Older idle', 'Fork'])
  assert.equal(fork.getAttribute('href'), '/stories/Forest/Fork')
})

test('zero-Thread Stories, keyboard row menus and explicit cross-Story action targets', async () => {
  const { calls } = await fixture()
  const user = userEvent.setup()
  const empty = stories().getByRole('link', { name: 'Empty' })
  assert.equal(empty.getAttribute('href'), '/stories/Empty')
  await user.click(stories().getByRole('button', { name: 'New Thread for Empty' }))
  await user.click(stories().getByRole('button', { name: 'New Story' }))
  const trigger = active().getByRole('button', { name: 'Thread actions for Fork' })
  trigger.focus()
  await user.keyboard('{Enter}')
  await screen.findByRole('menuitem', { name: 'Rename Thread' })
  await user.keyboard('{Home}{Enter}')
  await waitFor(() => assert.deepEqual(calls, [['new-thread', 'Empty', 'Empty'], 'new-story', ['rename', 'Fork', 'Forest']]))
  await user.click(stories().getByRole('button', { name: 'Stories' }))
  assert.equal(stories().queryByRole('link', { name: 'Empty' }), null)
})

test('Archived groups show inherited and independent children and keep independent archive after parent restore', async () => {
  const { calls, update } = await fixture()
  const user = userEvent.setup()
  assert.equal(archives().getByRole('button', { name: 'Archived' }).getAttribute('aria-expanded'), 'false')
  assert.equal(archives().queryByRole('link', { name: 'Retired' }), null)
  await user.click(archives().getByRole('button', { name: 'Archived' }))
  assert.ok(archives().getByRole('link', { name: 'Scratch' }))
  assert.match(archives().getByRole('link', { name: 'Inherited' }).getAttribute('aria-description')!, /Archived by parent/)
  assert.match(archives().getByRole('link', { name: 'Independent' }).getAttribute('aria-description')!, /Independently archived/)
  archives().getByRole('button', { name: 'Story actions for Retired' }).focus()
  await user.keyboard('{Enter}')
  await screen.findByRole('menuitem', { name: 'Restore Story' })
  await user.keyboard('{Home}{Enter}')
  assert.deepEqual(calls, [['restore', 'Retired', 'Retired']])
  await update({ ...catalog, stories: [...catalog.stories, story('Retired')], archivedStories: [],
    threads: [...catalog.threads, thread('Inherited', 'Retired', 1)], archivedThreads: catalog.archivedThreads.filter(t => t.id !== 'Inherited') })
  assert.ok(stories().getByRole('link', { name: 'Retired' }))
  assert.ok(active().getByRole('link', { name: 'Inherited' }))
  assert.ok(archives().getByRole('link', { name: 'Independent' }))
  assert.equal(archives().queryByRole('link', { name: 'Inherited' }), null)
  await user.click(archives().getByRole('button', { name: 'Archived Threads for Retired' }))
  assert.equal(archives().queryByRole('link', { name: 'Independent' }), null)
})
