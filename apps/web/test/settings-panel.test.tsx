import assert from 'node:assert/strict'
import { after, afterEach, test } from 'node:test'
import { JSDOM } from 'jsdom'
import { starterProfiles, type ModelCatalog, type OwnerSettings, type ThreadSettings } from '../src/lib/settings'

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost' })
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
  Node: dom.window.Node, MutationObserver: dom.window.MutationObserver,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
})
const { render, cleanup, screen, within, waitFor } = await import('@testing-library/react')
const { default: userEvent } = await import('@testing-library/user-event')
const { OwnerSettingsForm, ThreadSettingsForm } = await import('../src/components/settings-panel')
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
  await user.click(reviewer.getByLabelText('reviewer', { exact: true }))
  await user.type(reviewer.getByLabelText('Specialized scope'), 'reviewer:continuity')
  await user.click(reviewer.getByRole('button', { name: 'Assign scope' }))
  await user.selectOptions(reviewer.getByLabelText('Model'), 'remote/second')
  assert.equal((reviewer.getByLabelText('Thinking') as HTMLSelectElement).value, 'off')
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
  await user.click(within(screen.getByRole('group', { name: 'Planner' })).getByLabelText('reviewer', { exact: true }))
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
  await user.selectOptions(screen.getByLabelText('Creative mode'), 'autonomous')
  await user.click(screen.getByLabelText('Override Role profiles'))
  const author = within(screen.getByRole('group', { name: 'Author' }))
  await user.selectOptions(author.getByLabelText('Thinking'), 'high')
  await user.type(screen.getByLabelText('Tokens', { exact: true }), '0')
  await user.click(screen.getByRole('button', { name: 'Save Thread settings' }))
  await waitFor(() => assert.equal(saved.length, 1))
  assert.equal(saved[0]?.mode, 'autonomous')
  assert.equal(saved[0]?.profiles?.find(p => p.name === 'Author')?.thinking, 'high')
  assert.deepEqual(saved[0]?.budget, { maxTokens: 0 })
  await user.click(screen.getByLabelText('Override Role profiles'))
  await user.clear(screen.getByLabelText('Tokens', { exact: true }))
  await user.click(screen.getByRole('button', { name: 'Save Thread settings' }))
  await waitFor(() => assert.equal(saved.length, 2))
  assert.deepEqual(saved[1], { mode: 'autonomous', profiles: null, budget: {} })
})
