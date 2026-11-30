import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { LoginView } from '../src/components/auth-views'
import { LoginMethodsView, GitConnectionsView } from '../src/components/git-authorization-settings'
import type { GitAuthorizationView } from '../src/lib/git-connections'
import { oauthErrorMessage } from '../src/lib/oauth-error'

test('Login only renders enabled providers', () => {
  const html = renderToStaticMarkup(<LoginView providers={['github']} />)
  assert.match(html, /Continue with GitHub/)
  assert.doesNotMatch(html, /GitLab/)
  assert.match(html, /data-slot="card"/)
})
test('Login and Settings callback errors are safe', () => {
  const loginHtml = renderToStaticMarkup(<LoginView providers={['github']} callbackError="account_not_linked" />)
  assert.match(loginHtml, /already in use/)
  assert.match(oauthErrorMessage('social_account_already_linked') ?? '', /already linked to another Studio user/)
  const sanitized = oauthErrorMessage('<script>alert(1)</script>')
  assert.ok(sanitized && !sanitized.includes('<script>'))
})

test('separate login and Git views render exact identities and protect the final login', () => {
  const view: GitAuthorizationView = {
    loginMethods: [{ id: 'login', provider: 'github', providerAccountId: '42', connectionId: 'work' }],
    connections: [
      { id: 'work', provider: 'github', providerAccountId: '42', displayIdentity: 'work', authorizationSource: 'login', state: 'connected', loginAccountId: 'login' },
      { id: 'personal', provider: 'github', providerAccountId: '43', displayIdentity: 'personal', authorizationSource: 'independent', state: 'disconnected', loginAccountId: null },
    ], repositories: [], loginProviders: ['github'], independentProviders: ['github'],
  }
  const props = { view, busy: false, onAction: () => {}, onLink: () => {} }
  const login = renderToStaticMarkup(<LoginMethodsView {...props} />)
  assert.match(login, /At least one login method must remain/)
  assert.match(login, /Independently authorize the same identity/)
  assert.doesNotMatch(login, /personal/)
  const git = renderToStaticMarkup(<GitConnectionsView {...props} />)
  assert.match(git, /work \(42\)/)
  assert.match(git, /personal \(43\)/)
  assert.match(git, /Reconnect same identity/)
  assert.match(git, /Authorize independently/)
})

test('OAuth return target permits only canonical internal workspace paths', async () => {
  const { workspaceReturnPath } = await import('../src/lib/workspace-path')
  const story = '10ec2fce-6bda-4df4-a35c-836c7ef311a9'
  const thread = '346d1b89-0674-4395-8bf1-01ba5cbd8a62'
  assert.equal(workspaceReturnPath('/stories/' + story), '/stories/' + story)
  assert.equal(workspaceReturnPath('/stories/' + story + '/' + thread), '/stories/' + story + '/' + thread)
  assert.equal(workspaceReturnPath('/repos/add'), '/repos/add')
  assert.equal(workspaceReturnPath('/repos/' + story), '/repos/' + story)
  for (const target of ['/repos/../login', '/repos/add?redirect=https://attacker.example', '//attacker.example', 'https://attacker.example', '/stories/../../login',
    '/stories/' + story + '?redirect=https://attacker.example', '/stories/' + story + '/%2F%2Fattacker.example', '/stories/' + story + '/' + thread + '/extra']) {
    assert.equal(workspaceReturnPath(target), '/')
  }
})
