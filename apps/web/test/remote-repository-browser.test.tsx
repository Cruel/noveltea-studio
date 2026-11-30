import assert from 'node:assert/strict'
import { after, afterEach, test } from 'node:test'
import { JSDOM } from 'jsdom'
import type { CreateStoryRequest } from '../src/components/remote-repository-browser'

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost', pretendToBeVisual: true })
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
  Node: dom.window.Node, Element: dom.window.Element,
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window), MutationObserver: dom.window.MutationObserver,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
})
const { render, cleanup, screen } = await import('@testing-library/react')
const { default: userEvent } = await import('@testing-library/user-event')
const { NewStoryForm } = await import('../src/components/remote-repository-browser')
afterEach(cleanup)
after(() => dom.window.close())

function setup() {
  const user = userEvent.setup()
  const requests: CreateStoryRequest[] = []
  render(<NewStoryForm repositories={[
    { id: 'registered-github', sourceKind: 'remote', remoteFullName: 'org/registered', localRepoPath: null, archivedAt: null, connectionState: 'connected' },
    { id: 'revoked', sourceKind: 'remote', remoteFullName: 'org/revoked', localRepoPath: null, archivedAt: null, connectionState: 'disconnected' },
    { id: 'archived', sourceKind: 'remote', remoteFullName: 'org/archived', localRepoPath: null, archivedAt: '2026-01-01', connectionState: 'connected' },
    { id: 'local', sourceKind: 'local', remoteFullName: null, localRepoPath: '/repo', archivedAt: null, connectionState: null },
  ]} busy={false} onCreate={request => requests.push(request)} onCancel={() => {}} />)
  return { user, requests }
}
test('managed Story creates an implicit repository and offers quick add', async () => {
  const { user, requests } = setup()
  assert.equal(screen.getByRole('link', { name: 'Add a repository' }).getAttribute('href'), '/repos/add')
  await user.type(screen.getByLabelText('Title'), 'Managed Story')
  await user.click(screen.getByRole('button', { name: 'Create' }))
  assert.deepEqual(requests, [{ title: 'Managed Story', sourceKind: 'managed' }])
})
test('New Story initializes a nested remote directory while offering existing Story import', async () => {
  const { user, requests } = setup()
  await user.type(screen.getByLabelText('Title'), 'Connected Story')
  await user.click(screen.getByRole('combobox', { name: 'Repository' }))
  assert.equal(screen.queryByRole('option', { name: 'org/revoked' }), null)
  assert.equal(screen.queryByRole('option', { name: 'org/archived' }), null)
  await user.click(await screen.findByRole('option', { name: 'org/registered' }))
  assert.equal(screen.getByRole('link', { name: 'open the Repository' }).getAttribute('href'), '/repos/registered-github')
  await user.clear(screen.getByLabelText('Story subdirectory'))
  await user.type(screen.getByLabelText('Story subdirectory'), 'stories/new')
  await user.click(screen.getByRole('button', { name: 'Create' }))
  assert.deepEqual(requests, [{ title: 'Connected Story', repositoryId: 'registered-github', storySubdir: 'stories/new' }])
})
test('neutral bootstrap is opt-in, requires a branch when unknown, and forwards explicit abandonment', async () => {
  const { user, requests } = setup()
  await user.type(screen.getByLabelText('Title'), 'Bootstrap')
  await user.click(screen.getByRole('combobox', { name: 'Repository' }))
  await user.click(await screen.findByRole('option', { name: 'org/registered' }))
  await user.click(screen.getByRole('checkbox', { name: /authorize one neutral initial commit/ }))
  assert.equal((screen.getByRole('button', { name: 'Create' }) as HTMLButtonElement).disabled, true)
  await user.type(screen.getByLabelText('Initial branch'), 'main')
  await user.click(screen.getByRole('checkbox', { name: /Abandon a previous uncertain attempt/ }))
  await user.click(screen.getByRole('button', { name: 'Create' }))
  assert.deepEqual(requests, [{ title: 'Bootstrap', repositoryId: 'registered-github', storySubdir: 'story',
    bootstrap: { consent: true, branch: 'main', abandonUncertain: true } }])
})

test('registered local repository creates a nested Story', async () => {
  const { user, requests } = setup()
  await user.type(screen.getByLabelText('Title'), 'Local Story')
  await user.click(screen.getByRole('combobox', { name: 'Repository' }))
  await user.click(await screen.findByRole('option', { name: '/repo' }))
  await user.click(screen.getByRole('button', { name: 'Create' }))
  assert.deepEqual(requests, [{ title: 'Local Story', repositoryId: 'local', storySubdir: 'story' }])
})

test('Add Repository searches and pages candidates and requires a choice for multiple identities', async () => {
  const { RepositoryCandidates } = await import('../src/components/repository-catalog')
  const user = userEvent.setup()
  const selected: string[][] = []
  const connections = [{ id: 'work', label: 'Work' }, { id: 'personal', label: 'Personal' }]
  render(<RepositoryCandidates busy={false} discovery={{ githubApps: [], warnings: [{ connectionId: 'lab', label: 'Lab', message: 'Retry.' }],
    candidates: Array.from({ length: 26 }, (_, i) => ({ provider: 'github' as const, remoteId: String(i), name: 'org/project-' + i,
      defaultBranch: 'main', connections: i === 0 ? connections : connections.slice(0, 1), registeredId: null })) }}
    register={(...args) => selected.push(args)} />)
  assert.match(screen.getByRole('alert').textContent!, /Lab: Retry/)
  const first = screen.getAllByRole('button', { name: 'Add' })[0] as HTMLButtonElement
  assert.equal(first.disabled, true)
  await user.selectOptions(screen.getByLabelText('Git identity for org/project-0'), 'personal')
  await user.click(first)
  assert.deepEqual(selected, [['github', '0', 'personal']])
  await user.click(screen.getByRole('button', { name: 'Next' }))
  assert.ok(screen.getByText('org/project-25'))
  await user.type(screen.getByLabelText('Search repositories'), 'project-12')
  assert.ok(screen.getByText('org/project-12'))
  assert.equal(screen.queryByText('org/project-25'), null)
})

test('Repository detail combines retained Stories and detected paths with an actionable pinned Import selection', async () => {
  const { RepositoryStoryList } = await import('../src/components/repository-story-list')
  const commit = 'a'.repeat(40)
  const user = userEvent.setup()
  const continued: string[] = []
  const imports: unknown[] = []
  render(<RepositoryStoryList stories={[
    { id: 'registered', title: 'Registered Story', storySubdir: 'existing', archivedAt: null },
    { id: 'unpublished', title: 'Unpublished Story', storySubdir: 'local-only', archivedAt: null },
  ]} discovery={{ status: 'incomplete', commit, branch: 'main', canContinue: true, candidates: [
    { path: '', selection: null },
    { path: 'existing', selection: { repositoryId: 'repo', commit, branch: 'main', storySubdir: 'existing' } },
    { path: 'nested/new', selection: { repositoryId: 'repo', commit, branch: 'main', storySubdir: 'nested/new' } },
  ] }} busy={false} onContinue={sha => continued.push(sha)} onRefresh={() => {}} onImport={selection => imports.push(selection)} renderOpen={story => <a href={'/stories/' + story.id}>Open</a>} />)
  assert.equal(screen.getAllByRole('link', { name: 'Open' }).length, 2)
  assert.equal(screen.getAllByText('existing').length, 1)
  assert.ok(screen.getByText('Unpublished Story'))
  assert.ok(screen.getByText('nested/new'))
  assert.ok(screen.getByText('Root-level import unsupported'))
  await user.click(screen.getByRole('button', { name: 'Import' }))
  assert.deepEqual(imports, [{ repositoryId: 'repo', commit, branch: 'main', storySubdir: 'nested/new' }])
  assert.match(screen.getByRole('alert').textContent!, /incomplete/)
  await user.click(screen.getByRole('button', { name: 'Continue discovery' }))
  assert.deepEqual(continued, [commit])
})

test('Repository detail never represents denied or incomplete discovery as an empty remote repository', async () => {
  const { RepositoryStoryList } = await import('../src/components/repository-story-list')
  render(<RepositoryStoryList stories={[]} discovery={{ status: 'denied', commit: null, branch: null, candidates: [], canContinue: false }}
    busy={false} onContinue={() => {}} onRefresh={() => {}} renderOpen={() => null} />)
  assert.match(screen.getByRole('alert').textContent!, /denied/)
  assert.equal(screen.queryByText('No registered Stories or detected Story candidates.'), null)
})
