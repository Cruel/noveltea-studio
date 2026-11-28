import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { LoginView, ConnectedAccountsView } from '../src/components/auth-views'

test('Login only renders enabled providers', () => {
  const html = renderToStaticMarkup(<LoginView providers={['github']} />)
  assert.match(html, /Continue with GitHub/)
  assert.doesNotMatch(html, /GitLab/)
  assert.match(html, /data-slot="card"/)
})
test('Connected Git Accounts renders linked and available enabled providers', () => {
  const props = { providers: ['github', 'gitlab'] as const, accounts: [{ providerId: 'github', accountId: '123' }] }
  const html = renderToStaticMarkup(<ConnectedAccountsView providers={[...props.providers]} accounts={props.accounts} />)
  assert.match(html, /Connected/)
  assert.match(html, /Connect GitLab/)
  assert.doesNotMatch(html, /Connect GitHub/)
  assert.doesNotMatch(renderToStaticMarkup(<ConnectedAccountsView providers={['github']} accounts={props.accounts} />), /GitLab/)
})
