import assert from 'node:assert/strict'
import { after, afterEach, test } from 'node:test'
import { JSDOM } from 'jsdom'
import type { PiCredentialAction, PiCredentialView } from '../src/lib/pi-credentials'

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost' })
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element, Node: dom.window.Node, MutationObserver: dom.window.MutationObserver,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
})
const { render, cleanup, screen, waitFor } = await import('@testing-library/react')
const { default: userEvent } = await import('@testing-library/user-event')
const { PiCredentialsView } = await import('../src/components/pi-credentials-panel')
afterEach(cleanup)
after(() => dom.window.close())

test('API keys are masked, cleared after save and never returned in the management view', async () => {
  const user = userEvent.setup()
  const actions: PiCredentialAction[] = []
  const onAction = async (action: PiCredentialAction) => { actions.push(action) }
  const view: PiCredentialView = { providers: [{ id: 'openai', apiKey: true, deviceCode: false }], connected: [], oauth: null }
  const { rerender } = render(<PiCredentialsView view={view} busy={false} onAction={onAction} />)
  const input = screen.getByLabelText('API key') as HTMLInputElement
  assert.equal(input.type, 'password')
  await user.type(input, 'sk-test')
  await user.click(screen.getByRole('button', { name: 'Add key' }))
  await waitFor(() => assert.equal(input.value, ''))
  assert.deepEqual(actions[0], { action: 'save', provider: 'openai', key: 'sk-test' })
  rerender(<PiCredentialsView view={{ ...view, connected: [{ providerId: 'openai', type: 'api_key' }] }} busy={false} onAction={onAction} />)
  await user.type(input, 'sk-replacement')
  await user.click(screen.getByRole('button', { name: 'Update key' }))
  await user.click(screen.getByRole('button', { name: 'Test key openai' }))
  await screen.findByText('API key test passed.')
  await user.click(screen.getByRole('button', { name: 'Remove openai' }))
  assert.deepEqual(actions.slice(1), [
    { action: 'save', provider: 'openai', key: 'sk-replacement' },
    { action: 'test', provider: 'openai' },
    { action: 'remove', provider: 'openai' },
  ])
})

test('device-code flow presents the verification code, cancel, and disconnect actions', async () => {
  const user = userEvent.setup()
  const actions: PiCredentialAction[] = []
  const onAction = async (action: PiCredentialAction) => { actions.push(action) }
  const view: PiCredentialView = { providers: [{ id: 'openai-codex', apiKey: false, deviceCode: true }], connected: [], oauth: null }
  const { rerender } = render(<PiCredentialsView view={view} busy={false} onAction={onAction} />)
  await user.click(screen.getByRole('button', { name: 'Connect subscription' }))
  rerender(<PiCredentialsView view={{ ...view, oauth: { provider: 'openai-codex', status: 'pending', device: { userCode: 'ABCD-EFGH', verificationUri: 'https://auth.openai.com/codex/device' } } }} busy={false} onAction={onAction} />)
  assert.equal(screen.getByRole('link', { name: 'provider verification' }).getAttribute('href'), 'https://auth.openai.com/codex/device')
  assert.ok(screen.getByText('ABCD-EFGH'))
  await user.click(screen.getByRole('button', { name: 'Cancel connection' }))
  rerender(<PiCredentialsView view={{ ...view, connected: [{ providerId: 'openai-codex', type: 'oauth' }] }} busy={false} onAction={onAction} />)
  await user.click(screen.getByRole('button', { name: 'Disconnect openai-codex' }))
  assert.deepEqual(actions, [
    { action: 'connect', provider: 'openai-codex' },
    { action: 'cancel' },
    { action: 'remove', provider: 'openai-codex' },
  ])
})
