import { useState } from 'react'
import { createAuthClient } from 'better-auth/react'
import type { GitProvider } from '../lib/auth-config'
import { oauthErrorMessage } from '../lib/oauth-error'
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from './ui/card'
import { Button } from './ui/button'
import { Badge } from './ui/badge'
import { Alert, AlertDescription } from './ui/alert'
import { Separator } from './ui/separator'

const auth = createAuthClient()
const names = { github: 'GitHub', gitlab: 'GitLab' } as const

export function LoginView({ providers, callbackError }: { providers: GitProvider[]; callbackError?: string }) {
  const [error, setError] = useState(() => oauthErrorMessage(callbackError) ?? '')
  const [busy, setBusy] = useState(false)
  async function signIn(provider: GitProvider) {
    setBusy(true); setError('')
    try {
      const result = await auth.signIn.social({ provider, callbackURL: '/', errorCallbackURL: '/login' })
      if (result.error) setError('Unable to sign in. Try again.')
    } catch { setError('Unable to sign in. Try again.') }
    finally { setBusy(false) }
  }
  return <main className="grid min-h-dvh place-items-center p-4"><Card className="w-full max-w-sm">
    <CardHeader><CardTitle>NovelTea Studio</CardTitle><CardDescription>Sign in with a Git hosting account.</CardDescription></CardHeader>
    <CardContent className="grid gap-3">
      {providers.map(provider => <Button key={provider} disabled={busy} onClick={() => void signIn(provider)}>Continue with {names[provider]}</Button>)}
      {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
    </CardContent>
  </Card></main>
}

export function ConnectedAccountsView({ providers, accounts, callbackError }: {
  providers: GitProvider[]; accounts: { providerId: string; accountId: string }[]; callbackError?: string
}) {
  const [error, setError] = useState(() => oauthErrorMessage(callbackError) ?? '')
  const [busy, setBusy] = useState(false)
  async function link(provider: GitProvider) {
    setBusy(true); setError('')
    try {
      const result = await auth.linkSocial({ provider, callbackURL: '/accounts', errorCallbackURL: '/accounts' })
      if (result.error) setError('Unable to connect account. Try again.')
    } catch { setError('Unable to connect account. Try again.') }
    finally { setBusy(false) }
  }
  return <main className="mx-auto grid max-w-lg gap-4 p-6">
    <a href="/" className="text-sm text-primary">Back to workspace</a>
    <Card><CardHeader><CardTitle>Connected Git Accounts</CardTitle>
      <CardDescription>Link personal or work accounts to your Studio user.</CardDescription></CardHeader>
      <CardContent className="grid gap-4">
        {providers.map((provider, index) => <div key={provider} className="grid gap-3">
          {index > 0 && <Separator />}
          <div className="flex items-center justify-between gap-3">
            <span>{names[provider]}</span>
            {accounts.some(account => account.providerId === provider) ? <div className="flex items-center gap-2"><Badge variant="secondary">Connected</Badge><Button variant="outline" size="sm" disabled={busy} onClick={() => void link(provider)}>Reconnect {names[provider]}</Button></div> :
              <Button variant="outline" disabled={busy} onClick={() => void link(provider)}>Connect {names[provider]}</Button>}
          </div>
        </div>)}
        {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
        <Button variant="ghost" onClick={async () => {
          const result = await auth.signOut()
          if (result.error) setError('Unable to sign out.')
          else window.location.assign('/login')
        }}>Sign out</Button>
      </CardContent>
    </Card>
  </main>
}
