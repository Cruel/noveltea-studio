import assert from 'node:assert/strict'
import { after, afterEach, test } from 'node:test'
import { JSDOM } from 'jsdom'
import { useState } from 'react'

const dom = new JSDOM('<!doctype html><html class="dark"><body></body></html>', { url: 'http://localhost', pretendToBeVisual: true, runScripts: 'outside-only' })
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element, Node: dom.window.Node, MutationObserver: dom.window.MutationObserver,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window), localStorage: dom.window.localStorage,
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
})
let mobile = false
let systemDark = false
const media = new Map<string, EventTarget>()
Object.defineProperty(window, 'matchMedia', { value: (query: string) => {
  let target = media.get(query)
  if (!target) { target = new dom.window.EventTarget(); media.set(query, target) }
  return Object.assign(target, { media: query, matches: query.includes('900px') ? mobile : systemDark })
} })
const { render, cleanup, screen, within, waitFor, act } = await import('@testing-library/react')
const { default: userEvent } = await import('@testing-library/user-event')
const { WorkspaceLayout } = await import('../src/components/workspace-layout')
const { TooltipProvider } = await import('../src/components/ui/tooltip')
const { AppearanceSettings, AppearanceSync } = await import('../src/components/appearance-settings')
const { appearanceScript, appearanceKey } = await import('../src/lib/appearance')
const { DeleteThreadDialog } = await import('../src/components/delete-thread-dialog')
afterEach(() => { cleanup(); localStorage.clear(); media.clear(); mobile = false; systemDark = false })
after(() => dom.window.close())

function Chat() {
  const [draft, setDraft] = useState('')
  const [selected, setSelected] = useState(false)
  return <><textarea aria-label="Author prompt" value={draft} onChange={e => setDraft(e.target.value)} />
    <label><input type="checkbox" checked={selected} onChange={e => setSelected(e.target.checked)} />Protect decision</label></>
}
function Layout() {
  return <TooltipProvider><WorkspaceLayout sidebar={close => <button onClick={close}>Select Story</button>}
    chat={<Chat />} inspector={controls => <>{controls}<p>Story Inspector contents</p></>} /></TooltipProvider>
}

test('mobile drawer navigation and Inspector switching preserve unsent draft and approval selection', async () => {
  mobile = true
  const user = userEvent.setup()
  render(<Layout />)
  await user.type(screen.getByRole('textbox', { name: 'Author prompt' }), 'Unsent idea')
  await user.click(screen.getByRole('checkbox', { name: 'Protect decision' }))
  await user.click(screen.getByRole('button', { name: 'Open Stories and Threads' }))
  const drawer = await screen.findByRole('dialog', { name: 'Stories and Threads' })
  await user.click(within(drawer).getByRole('button', { name: 'Select Story' }))
  await waitFor(() => assert.equal(screen.queryByRole('dialog'), null))
  await user.click(screen.getByRole('tab', { name: 'Inspector' }))
  assert.equal(screen.queryByRole('textbox', { name: 'Author prompt' }), null)
  assert.ok(screen.getByRole('tabpanel', { name: 'Inspector' }))
  await user.click(screen.getByRole('tab', { name: 'Chat' }))
  assert.equal((screen.getByRole('textbox', { name: 'Author prompt' }) as HTMLTextAreaElement).value, 'Unsent idea')
  assert.equal((screen.getByRole('checkbox', { name: 'Protect decision' }) as HTMLInputElement).checked, true)
})

test('desktop sidebar collapse and accessible split adjustment persist across mounting', async () => {
  const user = userEvent.setup()
  const first = render(<Layout />)
  await user.click(screen.getByRole('button', { name: 'Collapse sidebar' }))
  assert.equal(screen.queryByRole('complementary'), null)
  const separator = screen.getByRole('separator', { name: 'Resize Chat and Inspector' })
  separator.focus()
  await user.keyboard('{End}{ArrowLeft}')
  assert.equal(separator.getAttribute('aria-valuenow'), '68')
  first.unmount()
  render(<Layout />)
  assert.ok(screen.getByRole('button', { name: 'Expand sidebar' }))
  assert.equal(screen.getByRole('separator', { name: 'Resize Chat and Inspector' }).getAttribute('aria-valuenow'), '68')
})

test('desktop pane shortcuts, keyboard sidebar resize and maximize persist without losing Chat state', async () => {
  const user = userEvent.setup()
  const first = render(<Layout />)
  const left = screen.getByRole('separator', { name: 'Resize sidebar' })
  assert.equal(left.getAttribute('aria-valuenow'), '240')
  left.focus()
  await user.keyboard('{ArrowRight}')
  assert.equal(left.getAttribute('aria-valuenow'), '250')
  const prompt = screen.getByRole('textbox', { name: 'Author prompt' }) as HTMLTextAreaElement
  await user.type(prompt, 'Draft')
  await user.keyboard('{Control>}b{/Control}')
  assert.equal(screen.getByRole('button', { name: 'Collapse sidebar' }).getAttribute('aria-expanded'), 'true')
  await user.keyboard('{Control>}{Alt>}b{/Alt}{/Control}')
  assert.equal(screen.getByRole('button', { name: 'Collapse Inspector' }).getAttribute('aria-expanded'), 'true')
  prompt.blur()
  await user.keyboard('{Control>}b{/Control}')
  assert.equal(screen.getByRole('button', { name: 'Expand sidebar' }).getAttribute('aria-expanded'), 'false')
  await user.keyboard('{Meta>}b{/Meta}')
  assert.equal(screen.getByRole('separator', { name: 'Resize sidebar' }).getAttribute('aria-valuenow'), '250')
  await user.keyboard('{Control>}{Alt>}b{/Alt}{/Control}')
  assert.ok(screen.getByText('Story Inspector contents').closest('[hidden]'))
  assert.equal(screen.getByRole('button', { name: 'Expand Inspector' }).getAttribute('aria-expanded'), 'false')
  await user.click(screen.getByRole('button', { name: 'Expand Inspector' }))
  await user.click(screen.getByRole('button', { name: 'Maximize Inspector' }))
  assert.equal(screen.queryByRole('textbox', { name: 'Author prompt' }), null)
  assert.equal(screen.getByRole('button', { name: 'Restore Inspector' }).getAttribute('aria-pressed'), 'true')
  await user.click(screen.getByRole('button', { name: 'Restore Inspector' }))
  assert.equal(screen.getByRole('textbox', { name: 'Author prompt' }), prompt)
  assert.equal(prompt.value, 'Draft')
  await user.click(screen.getByRole('button', { name: 'Maximize Inspector' }))
  first.unmount()
  const second = render(<Layout />)
  assert.ok(screen.getByRole('button', { name: 'Restore Inspector' }))
  assert.equal(screen.getByRole('separator', { name: 'Resize sidebar' }).getAttribute('aria-valuenow'), '250')
  await user.click(screen.getByRole('button', { name: 'Collapse Inspector' }))
  second.unmount()
  render(<Layout />)
  assert.ok(screen.getByRole('button', { name: 'Expand Inspector' }))
  assert.ok(screen.getByRole('textbox', { name: 'Author prompt' }))
})

test('explicit Inspector navigation reveals a collapsed desktop pane without changing mobile layout preferences', async () => {
  localStorage.setItem('studio.inspectorMode', 'collapsed')
  const view = (request?: { threadId: string; tab: 'graph'; focusToken: number }) =>
    <TooltipProvider><WorkspaceLayout sidebar={() => null} chat={<Chat />} inspector={controls => <>{controls}<p>Story Inspector contents</p></>}
      inspectorRequest={request} /></TooltipProvider>
  const first = render(view())
  assert.ok(screen.getByRole('button', { name: 'Expand Inspector' }))
  first.rerender(view({ threadId: 'thread', tab: 'graph', focusToken: 1 }))
  assert.ok(screen.getByRole('button', { name: 'Collapse Inspector' }))
  assert.equal(localStorage.getItem('studio.inspectorMode'), 'split')
  first.unmount()
  localStorage.setItem('studio.inspectorMode', 'collapsed')
  mobile = true
  render(view({ threadId: 'thread', tab: 'graph', focusToken: 2 }))
  assert.ok(screen.getByRole('tabpanel', { name: 'Inspector' }))
  assert.equal(localStorage.getItem('studio.inspectorMode'), 'collapsed')
  await act(async () => { mobile = false; window.matchMedia('(width < 900px)').dispatchEvent(new dom.window.Event('change')) })
  assert.ok(screen.getByRole('button', { name: 'Expand Inspector' }))
})

test('URL Inspector history reveals the pane once, preserving mobile Chat state and desktop collapse controls', async () => {
  const user = userEvent.setup()
  const view = (key: string, explicit: boolean, pathname = '/thread', requested = false) =>
    <TooltipProvider><WorkspaceLayout sidebar={() => null} chat={<Chat />} inspector={controls => <>{controls}<p>Story Inspector contents</p></>}
      inspectorLocation={{ key, pathname, explicit, requested }} /></TooltipProvider>
  mobile = true
  const initial = render(view('/thread?tab=read', true))
  assert.ok(screen.getByRole('tabpanel', { name: 'Inspector' }))
  await user.click(screen.getByRole('tab', { name: 'Chat' }))
  await user.type(screen.getByRole('textbox', { name: 'Author prompt' }), 'My draft')
  initial.rerender(view('/thread?tab=read', true))
  assert.ok(screen.getByRole('tabpanel', { name: 'Chat' }))
  initial.rerender(view('/other?tab=read', true, '/other'))
  assert.ok(screen.getByRole('tabpanel', { name: 'Chat' }))
  initial.rerender(view('/thread?tab=files', true, '/thread', true))
  assert.ok(screen.getByRole('tabpanel', { name: 'Inspector' }))
  await user.click(screen.getByRole('tab', { name: 'Chat' }))
  initial.rerender(view('/thread', false))
  assert.ok(screen.getByRole('tabpanel', { name: 'Inspector' }))
  await user.click(screen.getByRole('tab', { name: 'Chat' }))
  assert.equal((screen.getByRole('textbox', { name: 'Author prompt' }) as HTMLTextAreaElement).value, 'My draft')
  initial.unmount()

  mobile = false
  localStorage.setItem('studio.inspectorMode', 'collapsed')
  const desktop = render(view('/thread?tab=read', true))
  assert.ok(screen.getByRole('button', { name: 'Collapse Inspector' }))
  await user.click(screen.getByRole('button', { name: 'Collapse Inspector' }))
  desktop.rerender(view('/thread?tab=read', true))
  assert.ok(screen.getByRole('button', { name: 'Expand Inspector' }))
  desktop.rerender(view('/thread?tab=files', true))
  assert.ok(screen.getByRole('button', { name: 'Collapse Inspector' }))
})

test('appearance selection persists and early script restores theme; system tracks changes', async () => {
  const user = userEvent.setup()
  render(<><AppearanceSync /><AppearanceSettings /></>)
  await user.click(screen.getByRole('radio', { name: 'light' }))
  assert.equal(localStorage.getItem(appearanceKey), 'light')
  assert.equal(document.documentElement.classList.contains('dark'), false)
  document.documentElement.classList.add('dark')
  dom.window.eval(appearanceScript)
  assert.equal(document.documentElement.classList.contains('dark'), false)
  await user.click(screen.getByRole('radio', { name: 'system' }))
  assert.equal(localStorage.getItem(appearanceKey), 'system')
  systemDark = true
  await act(async () => { window.matchMedia('(prefers-color-scheme: dark)').dispatchEvent(new dom.window.Event('change')) })
  assert.equal(document.documentElement.classList.contains('dark'), true)
})

test('Thread deletion requires explicit AlertDialog confirmation and cancel does not delete', async () => {
  let confirmed = 0
  function Fixture() {
    const [open, setOpen] = useState(false)
    return <><button onClick={() => setOpen(true)}>Request deletion</button><DeleteThreadDialog title={open ? 'Draft' : undefined} busy={false} error="" onClose={() => setOpen(false)} onConfirm={() => { confirmed++; setOpen(false) }} /></>
  }
  const user = userEvent.setup()
  render(<Fixture />)
  await user.click(screen.getByRole('button', { name: 'Request deletion' }))
  const dialog = await screen.findByRole('alertdialog', { name: 'Delete Draft?' })
  assert.equal(confirmed, 0)
  await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  assert.equal(confirmed, 0)
  await user.click(screen.getByRole('button', { name: 'Request deletion' }))
  await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete Thread' }))
  assert.equal(confirmed, 1)
})
