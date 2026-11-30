import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createAuthClient } from 'better-auth/react'
import type { GitProvider } from '../lib/auth-config'
import type { GitAuthorizationView, GitConnectionView, RepositoryBindingView } from '../lib/git-connections'
import { oauthErrorMessage } from '../lib/oauth-error'
import { GitProviderIcon } from './git-provider-icon'
import { Alert, AlertDescription } from './ui/alert'
import { Badge } from './ui/badge'
import { Button } from './ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'
import { PanelSkeleton } from './ui/panel-skeleton'

const auth = createAuthClient()
const names = { github: 'GitHub', gitlab: 'GitLab' }
type Action =
  | { action: 'authorize'; provider: GitProvider; connectionId?: string }
  | { action: 'use-login' | 'remove-login'; accountId: string }
  | { action: 'disconnect'; connectionId: string }
  | { action: 'rebind'; repositoryId: string; connectionId: string }
const queryKey = ['git-authorization']
const label = (c: GitConnectionView) => c.displayIdentity ? c.displayIdentity + ' (' + c.providerAccountId + ')' : 'Account ' + c.providerAccountId

async function request(action?: Action) {
  const response = await fetch('/api/git-authorization', action ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(action), cache: 'no-store',
  } : { cache: 'no-store' })
  const data = await response.json()
  if (!response.ok) throw new Error(typeof data.error === 'string' ? data.error : 'Unable to manage Git authorization.')
  return data as GitAuthorizationView | { url: string }
}

type ViewProps = { view: GitAuthorizationView; busy: boolean; onAction: (action: Action) => void; onLink: (provider: GitProvider) => void }
function Identity({ provider, children }: { provider: GitProvider; children: React.ReactNode }) {
  return <span className="flex min-w-0 items-center gap-2"><GitProviderIcon provider={provider} /><span className="min-w-0 break-words">{names[provider]} · {children}</span></span>
}
export function LoginMethodsView({ view, busy, onAction, onLink }: ViewProps) {
  return <Card>
    <CardHeader><CardTitle>Login methods</CardTitle><CardDescription>These identities can sign in to your Studio account. Git repository access is managed separately.</CardDescription></CardHeader>
    <CardContent className="grid gap-4">
      {view.loginMethods.map(method => {
        const connection = view.connections.find(c => c.id === method.connectionId)
        const last = view.loginMethods.length <= 1
        return <div key={method.id} className="grid gap-2 border-b border-border pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Identity provider={method.provider}>{connection ? label(connection) : 'Account ' + method.providerAccountId}</Identity>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" disabled={busy || !view.loginProviders.includes(method.provider)} onClick={() => onLink(method.provider)}>Renew login</Button>
              <Button variant="outline" size="sm" disabled={busy || last || !!connection} onClick={() => onAction({ action: 'remove-login', accountId: method.id })}>Remove login</Button>
            </div>
          </div>
          {last && <p className="text-xs text-muted-foreground">At least one login method must remain.</p>}
          {connection && <p className="text-xs text-muted-foreground">This login backs a Git connection. Independently authorize the same identity in Git connections before removing it.</p>}
        </div>
      })}
      <div className="flex flex-wrap gap-2">{view.loginProviders.map(provider =>
        <Button key={provider} variant="outline" disabled={busy} onClick={() => onLink(provider)}><GitProviderIcon provider={provider} />Link {names[provider]} login</Button>)}</div>
    </CardContent>
  </Card>
}

function RepositoryBinding({ repo, connections, busy, onAction }: { repo: RepositoryBindingView; connections: GitConnectionView[]; busy: boolean; onAction: ViewProps['onAction'] }) {
  const [choice, setChoice] = useState('')
  const current = connections.find(c => c.id === repo.connectionId)
  const available = connections.filter(c => c.provider === repo.provider && c.state === 'connected' && c.id !== current?.id)
  const options = available.map(c => ({ value: c.id, label: label(c) }))
  const selected = available.some(c => c.id === choice) ? choice : null
  return <div className="grid gap-2 border-b border-border pb-3">
    <Identity provider={repo.provider}>{repo.name}</Identity>
    <p className="text-xs text-muted-foreground">Current binding: {current ? label(current) + (current.state !== 'connected' ? ' — ' + current.state : '') : 'Unresolved'}</p>
    {options.length ? <div className="flex flex-wrap items-center gap-2">
      <Select value={selected} items={options} onValueChange={value => setChoice(value ?? '')} disabled={busy}>
        <SelectTrigger aria-label={'Git identity for ' + repo.name} className="min-w-40"><SelectValue placeholder="Choose another identity" /></SelectTrigger>
        <SelectContent>{options.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}</SelectContent>
      </Select>
      <Button size="sm" variant="outline" disabled={busy || !selected} onClick={() => selected && onAction({ action: 'rebind', repositoryId: repo.id, connectionId: selected })}>Rebind Repository</Button>
    </div> : <p className="text-xs text-muted-foreground">Connect another authorized {names[repo.provider]} identity to change this binding.</p>}
  </div>
}

export function GitConnectionsView({ view, busy, onAction, onLink }: ViewProps) {
  return <div className="grid gap-4">
    <Card><CardHeader><CardTitle>Git connections</CardTitle><CardDescription>Repository authorization does not grant Studio sign-in access. Disconnecting retains your Repository bindings and Story history.</CardDescription></CardHeader>
      <CardContent className="grid gap-4">
        {view.connections.map(connection => <div key={connection.id} className="grid gap-2 border-b border-border pb-3">
          <div className="flex flex-wrap items-center gap-2"><Identity provider={connection.provider}>{label(connection)}</Identity>
            <Badge variant="outline">{connection.authorizationSource === 'login' ? 'Login-backed' : 'Independent'}</Badge>
            <Badge variant={connection.state === 'connected' ? 'secondary' : 'outline'}>{connection.state === 'connected' ? 'Connected' : connection.state === 'reauthorize' ? 'Reauthorization required' : 'Disconnected'}</Badge>
          </div>
          <div className="flex flex-wrap gap-2">
            {view.independentProviders.includes(connection.provider) && <Button variant="outline" size="sm" disabled={busy}
              onClick={() => onAction({ action: 'authorize', provider: connection.provider, connectionId: connection.id })}>
              {connection.authorizationSource === 'login' ? 'Authorize independently' : 'Reconnect same identity'}
            </Button>}
            {connection.authorizationSource === 'login' && connection.state !== 'connected' && <Button variant="outline" size="sm" disabled={busy || !view.loginProviders.includes(connection.provider)} onClick={() => onLink(connection.provider)}>Renew login authorization</Button>}
            {connection.authorizationSource === 'login' && connection.state !== 'connected' && connection.loginAccountId && <Button variant="outline" size="sm" disabled={busy} onClick={() => onAction({ action: 'use-login', accountId: connection.loginAccountId! })}>Use login authorization</Button>}
            {connection.state !== 'disconnected' && <Button variant="outline" size="sm" disabled={busy} onClick={() => onAction({ action: 'disconnect', connectionId: connection.id })}>Disconnect Git</Button>}
          </div>
        </div>)}
        {!view.connections.length && <p className="text-sm text-muted-foreground">No Git connections yet.</p>}
        {view.loginMethods.filter(method => !view.connections.some(c => c.provider === method.provider && c.providerAccountId === method.providerAccountId)).map(method =>
          <div key={method.id} className="flex flex-wrap items-center gap-2"><Identity provider={method.provider}>Account {method.providerAccountId}</Identity>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => onAction({ action: 'use-login', accountId: method.id })}>Use login for Git</Button>
          </div>)}
        <div className="flex flex-wrap gap-2">{view.independentProviders.map(provider => <Button key={provider} variant="outline" disabled={busy}
          onClick={() => onAction({ action: 'authorize', provider })}><GitProviderIcon provider={provider} />Connect {names[provider]} identity</Button>)}</div>
        {!view.independentProviders.length && <p className="text-xs text-muted-foreground">Independent Git authorization is not configured. Ask the operator to enable independent provider clients.</p>}
      </CardContent>
    </Card>
    <Card><CardHeader><CardTitle>Repository bindings</CardTitle><CardDescription>Rebinding verifies access to the same stable Repository before changing its authorized identity.</CardDescription></CardHeader>
      <CardContent className="grid gap-3">
        {!view.repositories.length && <p className="text-sm text-muted-foreground">No registered remote Repositories.</p>}
        {view.repositories.map(repo => <RepositoryBinding key={repo.id} repo={repo} connections={view.connections} busy={busy} onAction={onAction} />)}
      </CardContent>
    </Card>
  </div>
}

export function GitAuthorizationSettings({ section, callbackError, result }: { section: 'login' | 'git'; callbackError?: string; result?: string }) {
  const client = useQueryClient()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(() => oauthErrorMessage(callbackError) ?? (result === 'failed' ? 'Git authorization did not complete. Retry and select the requested identity.' : ''))
  const [message, setMessage] = useState(result === 'connected' ? 'Git identity authorized.' : '')
  const query = useQuery({ queryKey, queryFn: async () => {
    const value = await request()
    if ('url' in value) throw new Error('Invalid authorization response')
    return value
  }, retry: false })
  async function act(action: Action) {
    if (busy) return
    setBusy(true); setError(''); setMessage('')
    try {
      await client.cancelQueries({ queryKey })
      const value = await request(action)
      if ('url' in value) {
        window.location.assign(value.url)
        return
      }
      client.setQueryData(queryKey, value)
      await Promise.all([
        client.invalidateQueries({ queryKey: ['workspace'] }),
        client.invalidateQueries({ queryKey: ['repository-catalog'] }),
        client.invalidateQueries({ queryKey: ['repository-detail'] }),
        client.invalidateQueries({ queryKey: ['repository-discovery'] }),
      ])
      setMessage('Authorization settings updated.')
    } catch (e) { setError(e instanceof Error ? e.message : 'Unable to update authorization.') }
    finally { setBusy(false) }
  }
  async function link(provider: GitProvider) {
    if (busy) return
    setBusy(true); setError(''); setMessage('')
    try {
      const callback = '/settings?section=' + section
      const result = await auth.linkSocial({ provider, callbackURL: callback, errorCallbackURL: callback })
      if (result.error) throw new Error()
    } catch { setError('Unable to link login method. Try again.') }
    finally { setBusy(false) }
  }
  const View = section === 'login' ? LoginMethodsView : GitConnectionsView
  return <div className="grid gap-3">
    {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
    {message && <p role="status" className="text-sm">{message}</p>}
    {query.error ? <Alert variant="destructive"><AlertDescription>Unable to load authorization settings. <Button variant="outline" size="sm" onClick={() => void query.refetch()}>Retry</Button></AlertDescription></Alert>
      : !query.data ? <PanelSkeleton label="Loading authorization settings…" />
        : <View view={query.data} busy={busy} onAction={action => void act(action)} onLink={provider => void link(provider)} />}
  </div>
}
