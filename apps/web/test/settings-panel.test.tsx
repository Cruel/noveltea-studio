import assert from 'node:assert/strict'
import { after, afterEach, test } from 'node:test'
import { JSDOM } from 'jsdom'
import { useState } from 'react'
import type { PiCredentialView } from '../src/lib/pi-credentials'
import { starterProfiles, type ModelCatalog, type OwnerSettings, type ThreadSettings } from '../src/lib/settings'

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost', pretendToBeVisual: true })
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element, Node: dom.window.Node, MutationObserver: dom.window.MutationObserver,
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
})
dom.window.HTMLElement.prototype.scrollIntoView = () => {}
const { render, cleanup, screen, within, waitFor } = await import('@testing-library/react')
const { default: userEvent } = await import('@testing-library/user-event')
const { OwnerSettingsForm, ThreadSettingsForm, WorkspaceSettingsTabs } = await import('../src/components/settings-panel')
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
Object.assign(globalThis, { localStorage: dom.window.localStorage })
Object.defineProperty(window, 'matchMedia', { value: () => ({ matches: true }) })
afterEach(cleanup)
after(() => dom.window.close())

const catalog: ModelCatalog = { models: [
  { provider: 'local', id: 'first', thinkingLevels: ['off', 'medium', 'high'] },
  { provider: 'remote', id: 'second', thinkingLevels: ['off'] },
], message: null }
const initial = (): OwnerSettings => ({ profiles: starterProfiles(catalog.models), budget: {} })
const noop = () => {}

test('owner form creates, edits, assigns and deletes profiles, and saves Turn ceilings', async () => {
  const user = userEvent.setup()
  const saved: OwnerSettings[] = []
  render(<OwnerSettingsForm initial={initial()} catalog={catalog} onCancel={noop} onRefresh={async () => undefined}
    onSave={async value => { saved.push(value) }} />)
  const plan = within(screen.getByRole('group', { name: 'Plan & Review' }))
  await user.clear(plan.getByLabelText('Profile name'))
  await user.type(plan.getByLabelText('Profile name'), 'Planner')
  await user.click(screen.getByRole('button', { name: 'Add Role profile' }))
  const newProfile = within(screen.getByRole('group', { name: 'New profile' }))
  await user.clear(newProfile.getByLabelText('Profile name'))
  await user.type(newProfile.getByLabelText('Profile name'), 'Reviewer')
  const reviewer = within(screen.getByRole('group', { name: 'Reviewer' }))
  await user.click(reviewer.getByRole('checkbox', { name: 'reviewer' }))
  await user.type(reviewer.getByLabelText('Specialized scope'), 'reviewer:continuity')
  await user.click(reviewer.getByRole('button', { name: 'Assign scope' }))
  await user.click(reviewer.getByRole('combobox', { name: 'Model' }))
  await user.click(await screen.findByRole('option', { name: 'remote/second' }))
  assert.match(reviewer.getByRole('combobox', { name: 'Thinking' }).textContent ?? '', /^off/)
  await user.type(screen.getByLabelText('Tokens', { exact: true }), '100')
  await user.type(screen.getByLabelText('Cost (USD)', { exact: true }), '0.25')
  await user.click(screen.getByRole('button', { name: 'Save settings' }))
  await waitFor(() => assert.equal(saved.length, 1))
  assert.deepEqual(saved[0]?.profiles.find(p => p.name === 'Reviewer')?.scopes, ['reviewer', 'reviewer:continuity'])
  assert.equal(saved[0]?.profiles.find(p => p.name === 'Reviewer')?.modelId, 'second')
  assert.deepEqual(saved[0]?.budget, { maxTokens: 100, maxCostUsd: 0.25 })
  await user.click(reviewer.getByRole('button', { name: 'Delete profile' }))
  await user.click(screen.getByRole('button', { name: 'Save settings' }))
  await waitFor(() => assert.match(screen.getByRole('alert').textContent ?? '', /reviewer/))
  assert.equal(saved.length, 1)
  await user.click(within(screen.getByRole('group', { name: 'Planner' })).getByRole('checkbox', { name: 'reviewer' }))
  await user.click(screen.getByRole('button', { name: 'Save settings' }))
  await waitFor(() => assert.equal(saved.length, 2))
  assert.equal(saved[1]?.profiles.length, 2)
})

test('Thread form overrides mode, profiles and individual budget limits, then resets inheritance', async () => {
  const user = userEvent.setup()
  const saved: ThreadSettings[] = []
  render(<ThreadSettingsForm initial={{ mode: 'collaborative', profiles: null, budget: {} }}
    owner={{ ...initial(), budget: { maxTokens: 100 } }} catalog={catalog} onCancel={noop}
    onSave={async value => { saved.push(value) }} />)
  assert.equal(screen.getByLabelText('Tokens', { exact: true }).getAttribute('placeholder'), '100')
  await user.click(screen.getByRole('combobox', { name: 'Creative mode' }))
  await user.click(await screen.findByRole('option', { name: 'Autonomous' }))
  await user.click(screen.getByRole('checkbox', { name: 'Override Role profiles' }))
  const author = within(screen.getByRole('group', { name: 'Author' }))
  await user.click(author.getByRole('combobox', { name: 'Thinking' }))
  await user.click(await screen.findByRole('option', { name: 'high' }))
  await user.type(screen.getByLabelText('Tokens', { exact: true }), '0')
  await user.click(screen.getByRole('button', { name: 'Save Thread settings' }))
  await waitFor(() => assert.equal(saved.length, 1))
  assert.equal(saved[0]?.mode, 'autonomous')
  assert.equal(saved[0]?.profiles?.find(p => p.name === 'Author')?.thinking, 'high')
  assert.deepEqual(saved[0]?.budget, { maxTokens: 0 })
  await user.click(screen.getByRole('checkbox', { name: 'Override Role profiles' }))
  await user.clear(screen.getByLabelText('Tokens', { exact: true }))
  await user.click(screen.getByRole('button', { name: 'Save Thread settings' }))
  await waitFor(() => assert.equal(saved.length, 2))
  assert.deepEqual(saved[1], { mode: 'autonomous', profiles: null, budget: {} })
})

test('reset Thread overrides restores saved Creative mode and clears all overrides', async () => {
  const user = userEvent.setup()
  const saved: ThreadSettings[] = []
  render(<ThreadSettingsForm initial={{ mode: 'autonomous', profiles: initial().profiles, budget: { maxTokens: 0, maxModelCalls: 5 } }}
    owner={initial()} catalog={catalog} onCancel={noop} onSave={async value => { saved.push(value) }} />)
  await user.click(screen.getByRole('button', { name: 'Reset overrides' }))
  await user.click(screen.getByRole('button', { name: 'Save Thread settings' }))
  await waitFor(() => assert.deepEqual(saved, [{ mode: 'autonomous', profiles: null, budget: {} }]))
})

test('owner can save a zero budget with no available Pi credentials', async () => {
  const user = userEvent.setup()
  const saved: OwnerSettings[] = []
  render(<OwnerSettingsForm initial={{ profiles: [], budget: {} }} catalog={{ models: [], message: 'No available Pi models.' }}
    onCancel={noop} onRefresh={async () => undefined} onSave={async value => { saved.push(value) }} />)
  await user.type(screen.getByLabelText('Model calls'), '0')
  await user.click(screen.getByRole('button', { name: 'Save settings' }))
  await waitFor(() => assert.deepEqual(saved, [{ profiles: [], budget: { maxModelCalls: 0 } }]))
})

test('model catalog refresh preserves a budget draft and seeds starter profiles', async () => {
  const user = userEvent.setup()
  const props = { onCancel: noop, onRefresh: async () => undefined, onSave: async () => undefined }
  const { rerender } = render(<OwnerSettingsForm initial={{ profiles: [], budget: {} }} catalog={{ models: [], message: 'No available Pi models.' }} {...props} />)
  await user.type(screen.getByLabelText('Tokens'), '100')
  rerender(<OwnerSettingsForm initial={initial()} catalog={catalog} {...props} />)
  assert.ok(await screen.findByRole('group', { name: 'Plan & Review' }))
  assert.equal((screen.getByLabelText('Tokens') as HTMLInputElement).value, '100')
  rerender(<OwnerSettingsForm initial={initial()} catalog={{ models: [], message: 'No available Pi models.' }} {...props} />)
  assert.equal(screen.getAllByText('Model unavailable').length, 2)
  assert.equal((screen.getByLabelText('Tokens') as HTMLInputElement).value, '100')
})

test('OAuth Settings tabs keep the Role profile draft and device login alive through a catalog refresh', async () => {
  const user = userEvent.setup()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  const disconnected: PiCredentialView = {
    providers: [{ id: 'openai-codex', apiKey: false, deviceCode: true }], connected: [], oauth: null,
  }
  const pending: PiCredentialView = { ...disconnected,
    oauth: { provider: 'openai-codex', status: 'pending', device: { userCode: 'ABCD', verificationUri: 'https://example.com/device' } },
  }
  const connected: PiCredentialView = { ...disconnected,
    connected: [{ providerId: 'openai-codex', type: 'oauth' }], oauth: { provider: 'openai-codex', status: 'connected' },
  }
  let view = disconnected
  let complete = false
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    assert.equal(input, '/api/pi-credentials')
    if (init?.method === 'POST') {
      assert.equal(JSON.parse(String(init.body)).action, 'connect')
      view = pending
    } else if (complete) view = connected
    return Response.json(view)
  }
  let refreshed = 0
  function Fixture() {
    const [available, setAvailable] = useState(false)
    return <WorkspaceSettingsTabs authMode="oauth" onCredentialsChanged={async () => { refreshed++; setAvailable(true) }}>
      <OwnerSettingsForm initial={available ? initial() : { profiles: [], budget: {} }}
        catalog={available ? catalog : { models: [], message: 'No available Pi models.' }}
        onCancel={noop} onSave={async () => undefined} onRefresh={async () => undefined} />
    </WorkspaceSettingsTabs>
  }
  try {
    render(<QueryClientProvider client={client}><Fixture /></QueryClientProvider>)
    const roles = screen.getByRole('tab', { name: 'Role Profiles & Budgets' })
    assert.equal(roles.getAttribute('aria-selected'), 'true')
    await user.type(screen.getByLabelText('Tokens'), '42')
    const credentials = screen.getByRole('tab', { name: 'Model connections' })
    await user.click(credentials)
    await user.click(await screen.findByRole('button', { name: 'Connect subscription' }))
    await screen.findByText('ABCD')
    await user.click(roles)
    assert.equal(screen.queryByRole('button', { name: 'Cancel connection' }), null)
    complete = true
    await waitFor(() => assert.equal(refreshed, 1), { timeout: 5000 })
    assert.ok(await screen.findByRole('group', { name: 'Plan & Review' }))
    assert.equal((screen.getByLabelText('Tokens') as HTMLInputElement).value, '42')
    await user.click(credentials)
    assert.ok(await screen.findByText('Subscription connected.'))
  } finally { cleanup(); client.clear(); globalThis.fetch = originalFetch }
})

test('local Settings opens on Role Profiles & Budgets and supports keyboard navigation to Appearance', async () => {
  const user = userEvent.setup()
  render(<WorkspaceSettingsTabs authMode="local" onCredentialsChanged={async () => undefined}>
    <OwnerSettingsForm initial={initial()} catalog={catalog} onCancel={noop} onSave={async () => undefined} onRefresh={async () => undefined} />
  </WorkspaceSettingsTabs>)
  const roles = screen.getByRole('tab', { name: 'Role Profiles & Budgets' })
  assert.equal(roles.getAttribute('aria-selected'), 'true')
  assert.equal(screen.queryByRole('tab', { name: 'Model connections' }), null)
  const profile = within(screen.getByRole('group', { name: 'Plan & Review' }))
  const name = profile.getByLabelText('Profile name') as HTMLInputElement
  await user.clear(name)
  await user.type(name, 'Unsaved planner')
  roles.focus()
  await user.keyboard('{ArrowRight}{Enter}')
  assert.equal(screen.getByRole('tab', { name: 'Appearance' }).getAttribute('aria-selected'), 'true')
  assert.ok(screen.getByRole('radio', { name: 'system' }))
  assert.equal(screen.queryByRole('button', { name: 'Save settings' }), null)
  await user.keyboard('{ArrowLeft}{Enter}')
  assert.equal(roles.getAttribute('aria-selected'), 'true')
  assert.equal((within(screen.getByRole('group', { name: 'Unsaved planner' })).getByLabelText('Profile name') as HTMLInputElement).value, 'Unsaved planner')
})
