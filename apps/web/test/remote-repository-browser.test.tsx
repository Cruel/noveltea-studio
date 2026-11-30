import assert from 'node:assert/strict'
import { after, afterEach, test } from 'node:test'
import { JSDOM } from 'jsdom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { CreateStoryRequest } from '../src/components/remote-repository-browser'
import type { GitProvider } from '../src/lib/auth-config'

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost', pretendToBeVisual: true })
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
  Node: dom.window.Node, Element: dom.window.Element,
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window), MutationObserver: dom.window.MutationObserver,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
})
const { render, cleanup, screen, waitFor } = await import('@testing-library/react')
const { default: userEvent } = await import('@testing-library/user-event')
const { NewStoryForm } = await import('../src/components/remote-repository-browser')
afterEach(cleanup)
after(() => dom.window.close())

function setup(hosts: GitProvider[], local = false) {
  const user = userEvent.setup()
  const requests: CreateStoryRequest[] = []
  const loaded: GitProvider[] = []
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } })
  render(<QueryClientProvider client={client}><NewStoryForm local={local} hosts={hosts} connections={hosts.map(provider => ({ id: provider + '-connection', provider, providerAccountId: provider, displayIdentity: provider, authorizationSource: 'independent', state: 'connected', loginAccountId: null }))} busy={false}
    loadRepositories={async host => { loaded.push(host); return [{ id: '10', fullName: host + '/story', defaultBranch: 'main' }] }}
    onCreate={request => requests.push(request)} onCancel={() => {}} /></QueryClientProvider>)
  return { user, requests, loaded }
}
test('only enabled linked hosts are offered; managed creation submits no repository fields', async () => {
  const { user, requests, loaded } = setup(['github'])
  assert.equal(screen.queryByRole('radio', { name: 'GitLab' }), null)
  assert.equal(screen.queryByRole('radio', { name: 'Connect local Git repository' }), null)
  assert.ok(screen.getByRole('radio', { name: 'GitHub' }))
  await user.type(screen.getByLabelText('Title'), 'Managed Story')
  await user.click(screen.getByRole('button', { name: 'Create' }))
  assert.deepEqual(requests, [{ title: 'Managed Story', sourceKind: 'managed' }])
  assert.deepEqual(loaded, [])
})
test('remote creation switches hosts, resets repository selection and submits the chosen Story subdirectory', async () => {
  const { user, requests, loaded } = setup(['github', 'gitlab'])
  await user.type(screen.getByLabelText('Title'), 'Connected Story')
  await user.click(screen.getByRole('radio', { name: 'GitHub' }))
  await user.click(await screen.findByRole('combobox', { name: 'Repository' }))
  await user.click(await screen.findByRole('option', { name: 'github/story' }))
  await user.click(screen.getByRole('radio', { name: 'GitLab' }))
  await user.click(await screen.findByRole('combobox', { name: 'Repository' }))
  const gitlab = await screen.findByRole('option', { name: 'gitlab/story' })
  assert.equal((screen.getByRole('button', { name: 'Create' }) as HTMLButtonElement).disabled, true)
  await user.click(gitlab)
  const subdir = screen.getByLabelText('Story subdirectory')
  await user.clear(subdir)
  assert.equal((screen.getByRole('button', { name: 'Create' }) as HTMLButtonElement).disabled, true)
  await user.type(subdir, 'nested/story')
  await user.click(screen.getByRole('button', { name: 'Create' }))
  await waitFor(() => assert.equal(requests.length, 1))
  assert.deepEqual(requests, [{ title: 'Connected Story', sourceKind: 'gitlab', remoteRepoId: '10', connectionId: 'gitlab-connection', storySubdir: 'nested/story' }])
  assert.deepEqual(loaded, ['github', 'gitlab'])
})
test('local mode offers local and managed Stories without remote hosts', async () => {
  const { user, requests } = setup([], true)
  assert.equal(screen.queryByRole('radio', { name: 'GitHub' }), null)
  await user.click(screen.getByRole('radio', { name: 'Connect local Git repository' }))
  await user.type(screen.getByLabelText('Title'), 'Local Story')
  await user.type(screen.getByLabelText('Absolute repository path'), '/repo')
  await user.click(screen.getByRole('button', { name: 'Create' }))
  assert.deepEqual(requests, [{ title: 'Local Story', sourceKind: 'local', repoPath: '/repo', storySubdir: '' }])
})

test('multiple identities of the same provider require selection before repository discovery', async () => {
  const user = userEvent.setup()
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } })
  const requests: CreateStoryRequest[] = []
  const loaded: string[] = []
  render(<QueryClientProvider client={client}><NewStoryForm local={false} hosts={['github']} busy={false}
    connections={['work', 'personal'].map(id => ({ id, provider: 'github', providerAccountId: id, displayIdentity: id, authorizationSource: 'independent', state: 'connected', loginAccountId: null }))}
    loadRepositories={async (_, id) => { loaded.push(id); return [{ id: '10', fullName: 'org/repo', defaultBranch: 'main' }] }}
    onCreate={request => requests.push(request)} onCancel={() => {}} /></QueryClientProvider>)
  await user.type(screen.getByLabelText('Title'), 'Remote')
  await user.click(screen.getByRole('radio', { name: 'GitHub' }))
  assert.deepEqual(loaded, [])
  assert.equal(screen.queryByRole('combobox', { name: 'Repository' }), null)
  await user.click(screen.getByRole('combobox', { name: 'Git identity' }))
  await user.click(await screen.findByRole('option', { name: 'work' }))
  await user.click(await screen.findByRole('combobox', { name: 'Repository' }))
  await user.click(await screen.findByRole('option', { name: 'org/repo' }))
  await user.click(screen.getByRole('button', { name: 'Create' }))
  assert.deepEqual(loaded, ['work'])
  assert.deepEqual(requests, [{ title: 'Remote', sourceKind: 'github', connectionId: 'work', remoteRepoId: '10', storySubdir: 'story' }])
})
