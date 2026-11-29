import assert from 'node:assert/strict'
import { after, afterEach, test } from 'node:test'
import { JSDOM } from 'jsdom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { PublicationPreview, PublishRequest } from '../src/lib/publication'

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost', pretendToBeVisual: true })
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element, Node: dom.window.Node, MutationObserver: dom.window.MutationObserver,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
})
const { render, cleanup, screen, waitFor } = await import('@testing-library/react')
const { default: userEvent } = await import('@testing-library/user-event')
const { PublishSheet } = await import('../src/components/publish-sheet')
afterEach(cleanup)
after(() => dom.window.close())

const preview: PublicationPreview = {
  provider: 'github', commitSha: 'a'.repeat(40), baseSha: 'b'.repeat(40),
  remoteBranch: 'studio/thread', targetBranch: 'main', diagnostics: [], protection: 'checked', blockers: [],
  protectedFindings: [{ decisionId: 'creative-direction.harbor#setting', category: 'changed', message: 'Changed protected decision',
    before: { statement: 'Harbor', origin: 'user', authority: 'user-protected' }, after: { statement: 'Mars', origin: 'user', authority: 'user-protected' } }], linked: null,
}
const link = { number: 12, url: 'https://github.com/org/repo/pull/12', headSha: preview.commitSha, open: true, draft: true }

function setup(load: () => Promise<PublicationPreview>, publish: (input: PublishRequest) => Promise<PublicationPreview>, provider = preview.provider) {
  const user = userEvent.setup()
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } })
  render(<QueryClientProvider client={client}><PublishSheet threadId="thread" provider={provider}
    loadPreview={load} publish={(_thread, input) => publish(input)} /></QueryClientProvider>)
  return user
}

test('Publish Sheet displays the pinned revision and requires explicit Protected canon confirmation', async () => {
  const requests: PublishRequest[] = []
  const user = setup(async () => preview, async input => { requests.push(input); return { ...preview, linked: link } })
  await user.click(screen.getByRole('button', { name: 'Publish' }))
  assert.ok(await screen.findByRole('dialog', { name: 'Publish Sheet' }))
  assert.ok(await screen.findByText('Before: Harbor'))
  assert.ok(screen.getByText('After: Mars'))
  assert.ok(screen.getByText(preview.commitSha))
  const button = screen.getByRole('button', { name: 'Create Draft Pull Request' }) as HTMLButtonElement
  assert.equal(button.disabled, true)
  await user.click(screen.getByRole('checkbox', { name: /explicitly confirm/ }))
  assert.equal(button.disabled, false)
  await user.click(button)
  await waitFor(() => assert.deepEqual(requests, [{ commitSha: preview.commitSha, confirmProtectedCanon: true }]))
  assert.equal((await screen.findByRole('link', { name: 'Pull Request #12' })).getAttribute('href'), link.url)
  assert.ok(screen.getByText('Open Draft'))
  assert.ok(screen.getByText('Draft Pull Request published.'))
})

test('Publish Sheet shows validation blockers and linked conflicts without enabling Publication', async () => {
  let calls = 0
  const user = setup(async () => ({ ...preview, provider: 'gitlab', protection: 'unverified', blockers: ['Remote Publication branch diverged.'],
    diagnostics: [{ code: 'baseline-invalid', message: 'Cannot verify Git baseline', severity: 'error' }],
    linked: { ...link, open: false, draft: false, url: 'https://gitlab.com/org/repo/-/merge_requests/12' } }), async () => { calls++; return preview }, 'gitlab')
  await user.click(screen.getByRole('button', { name: 'Publish' }))
  assert.ok(await screen.findByText('Remote Publication branch diverged.'))
  assert.ok(screen.getByText(/baseline-invalid/))
  assert.ok(screen.getByText('Closed or merged'))
  assert.equal((screen.getByRole('button', { name: 'Update Draft Merge Request' }) as HTMLButtonElement).disabled, true)
  assert.equal(calls, 0)
})

test('a stale revision conflict requires refreshing and reconfirming Protected canon', async () => {
  let next = preview
  let calls = 0
  const user = setup(async () => next, async () => { calls++; throw new Error('Thread revision changed; refresh the Publish Sheet.') })
  await user.click(screen.getByRole('button', { name: 'Publish' }))
  await user.click(await screen.findByRole('checkbox'))
  await user.click(screen.getByRole('button', { name: 'Create Draft Pull Request' }))
  assert.ok(await screen.findByText('Thread revision changed; refresh the Publish Sheet.'))
  next = { ...preview, commitSha: 'c'.repeat(40) }
  await user.click(screen.getByRole('button', { name: 'Refresh preview' }))
  assert.ok(await screen.findByText(next.commitSha))
  assert.equal(screen.getByRole('checkbox').getAttribute('aria-checked'), 'false')
  assert.equal((screen.getByRole('button', { name: 'Create Draft Pull Request' }) as HTMLButtonElement).disabled, true)
  assert.equal(calls, 1)
})
