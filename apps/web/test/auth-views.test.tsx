import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { LoginView, ConnectedAccountsView } from '../src/components/auth-views'
import { oauthErrorMessage } from '../src/lib/oauth-error'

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
  assert.doesNotMatch(html, /Sign out/, "Sign out belongs only in the shared account menu")
  assert.match(html, /Connect GitLab/)
  assert.doesNotMatch(html, /Connect GitHub/)
  assert.doesNotMatch(renderToStaticMarkup(<ConnectedAccountsView providers={['github']} accounts={props.accounts} />), /GitLab/)
})
test('Login and Connected Accounts render safe alerts for OAuth callback errors', () => {
  const loginHtml = renderToStaticMarkup(<LoginView providers={['github']} callbackError="account_not_linked" />)
  assert.match(loginHtml, /already in use/)
  const accountsHtml = renderToStaticMarkup(<ConnectedAccountsView providers={['github', 'gitlab']} accounts={[]} callbackError="social_account_already_linked" />)
  assert.match(accountsHtml, /already linked to another Studio user/)
  const sanitized = oauthErrorMessage('<script>alert(1)</script>')
  assert.ok(sanitized && !sanitized.includes('<script>'))
})
