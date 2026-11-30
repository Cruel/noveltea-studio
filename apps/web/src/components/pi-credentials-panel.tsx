import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Alert, AlertDescription } from './ui/alert'
import { Badge } from './ui/badge'
import { Button } from './ui/button'
import { Card, CardContent, CardHeader, CardTitle } from './ui/card'
import { Field, FieldLabel } from './ui/field'
import { Input } from './ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'
import type { PiCredentialAction, PiCredentialView } from '../lib/pi-credentials'

async function request(action?: PiCredentialAction, signal?: AbortSignal): Promise<PiCredentialView> {
  const response = await fetch('/api/pi-credentials', action ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(action),
  } : { cache: 'no-store', signal })
  if (!response.ok) throw new Error('Unable to complete credential action. Check provider access and retry.')
  return response.json()
}

export function PiCredentialsView({ view, busy, onAction }: {
  view: PiCredentialView; busy: boolean; onAction: (action: PiCredentialAction) => Promise<unknown>
}) {
  const [provider, setProvider] = useState('')
  const [key, setKey] = useState('')
  const [message, setMessage] = useState('')
  const [error, setError] = useState(false)
  const selected = view.providers.find(p => p.id === provider) ?? view.providers[0]
  const pending = view.oauth?.status === 'starting' || view.oauth?.status === 'pending'
  async function act(action: PiCredentialAction) {
    setMessage(''); setError(false)
    try {
      await onAction(action)
      setMessage(action.action === 'test' ? 'API key test passed.' : '')
    } catch { setError(true); setMessage('Unable to complete credential action. Check provider access and retry.') }
    finally { if (action.action === 'save') setKey('') }
  }
  return <Card>
    <CardHeader><CardTitle>Model connections</CardTitle></CardHeader>
    <CardContent className="flex flex-col gap-4">
      <p className="text-sm text-muted-foreground">Credentials are encrypted and scoped to your account. Testing a saved API key makes a small billable model request.</p>
      {view.connected.map(item => <div key={item.providerId} className="flex items-center gap-2 flex-wrap">
        <strong>{item.providerId}</strong><Badge variant="secondary">{item.type === 'oauth' ? 'Subscription' : 'API key'}</Badge>
        {item.type === 'api_key' && <Button type="button" size="sm" variant="outline" disabled={busy} aria-label={'Test key ' + item.providerId} onClick={() => void act({ action: 'test', provider: item.providerId })}>Test key</Button>}
        <Button type="button" size="sm" variant="outline" disabled={busy} aria-label={(item.type === 'oauth' ? 'Disconnect ' : 'Remove ') + item.providerId} onClick={() => { setProvider(item.providerId); setKey(''); void act({ action: 'remove', provider: item.providerId }) }}>{item.type === 'oauth' ? 'Disconnect' : 'Remove'}</Button>
      </div>)}
      {!view.connected.length && <p>No connected providers.</p>}
      {selected && <Field>
        <FieldLabel id="pi-provider-label">Provider</FieldLabel>
        <Select value={selected.id} onValueChange={value => { if (value) setProvider(value); setKey('') }} disabled={busy}>
          <SelectTrigger aria-labelledby="pi-provider-label"><SelectValue /></SelectTrigger>
          <SelectContent>{view.providers.map(p => <SelectItem key={p.id} value={p.id}>{p.id}</SelectItem>)}</SelectContent>
        </Select>
      </Field>}
      {selected?.apiKey && <Field>
        <FieldLabel htmlFor="pi-api-key">API key</FieldLabel>
        <Input id="pi-api-key" type="password" autoComplete="off" maxLength={8192} value={key} onChange={e => setKey(e.target.value)} />
        <Button type="button" disabled={busy || !key.trim()} onClick={() => void act({ action: 'save', provider: selected.id, key })}>{view.connected.some(c => c.providerId === selected.id) ? 'Update key' : 'Add key'}</Button>
      </Field>}
      {selected?.deviceCode && <Button type="button" variant="outline" disabled={busy || pending} onClick={() => void act({ action: 'connect', provider: selected.id })}>Connect subscription</Button>}
      {pending && <Alert><AlertDescription>
        <p role="status">Connecting {view.oauth?.provider}…</p>
        {view.oauth?.device && <p>Open <a href={view.oauth.device.verificationUri} target="_blank" rel="noopener noreferrer" className="underline">provider verification</a> and enter <strong>{view.oauth.device.userCode}</strong>.</p>}
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void act({ action: 'cancel' })}>Cancel connection</Button>
      </AlertDescription></Alert>}
      {view.oauth?.status === 'connected' && <p role="status">Subscription connected.</p>}
      {view.oauth?.status === 'failed' && <Alert variant="destructive"><AlertDescription>Device-code connection failed. Try again.</AlertDescription></Alert>}
      {message && (error ? <Alert variant="destructive"><AlertDescription>{message}</AlertDescription></Alert> : <p role="status">{message}</p>)}
    </CardContent>
  </Card>
}

export function PiCredentialsPanel({ onChanged }: { onChanged: () => Promise<unknown> }) {
  const client = useQueryClient()
  const [busy, setBusy] = useState(false)
  const query = useQuery({ queryKey: ['pi-credentials'], queryFn: ({ signal }) => request(undefined, signal),
    refetchIntervalInBackground: true,
    refetchInterval: query => !busy && ['starting', 'pending'].includes(query.state.data?.oauth?.status ?? '') ? 1500 : false,
  })
  const connected = JSON.stringify(query.data?.connected ?? [])
  useEffect(() => {
    if (query.data?.oauth?.status === 'connected') void onChanged()
  // Refresh once after a device login becomes connected, including a same-provider reconnect.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query.data?.oauth?.status, connected])
  if (query.error) return <Alert variant="destructive"><AlertDescription>Unable to load model connections.</AlertDescription></Alert>
  if (!query.data) return <p>Loading model connections…</p>
  return <PiCredentialsView view={query.data} busy={busy} onAction={async action => {
    setBusy(true)
    try {
      await client.cancelQueries({ queryKey: ['pi-credentials'] })
      const view = await request(action)
      client.setQueryData(['pi-credentials'], view)
      if (action.action === 'save' || action.action === 'remove') await onChanged()
    } finally { setBusy(false) }
  }} />
}
