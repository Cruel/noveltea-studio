import { useState } from 'react'
import { createAuthClient } from 'better-auth/react'
import type { GitProvider } from '../lib/auth-config'
import { workspaceReturnPath } from '../lib/workspace-path'
import { oauthErrorMessage } from '../lib/oauth-error'
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from './ui/card'
import { Button } from './ui/button'
import { Alert, AlertDescription } from './ui/alert'
import { GitProviderIcon } from './git-provider-icon'

const auth = createAuthClient()
const names = { github: 'GitHub', gitlab: 'GitLab' } as const

export function LoginView({ providers, callbackError, returnTo }: { providers: GitProvider[]; callbackError?: string; returnTo?: string }) {
  const [error, setError] = useState(() => oauthErrorMessage(callbackError) ?? '')
  const [busy, setBusy] = useState(false)
  async function signIn(provider: GitProvider) {
    setBusy(true); setError('')
    try {
      const callbackURL = workspaceReturnPath(returnTo)
      const errorCallbackURL = callbackURL === '/' ? '/login' : '/login?returnTo=' + encodeURIComponent(callbackURL)
      const result = await auth.signIn.social({ provider, callbackURL, errorCallbackURL })
      if (result.error) setError('Unable to sign in. Try again.')
    } catch { setError('Unable to sign in. Try again.') }
    finally { setBusy(false) }
  }
  return <main className="grid min-h-dvh place-items-center p-4"><Card className="w-full max-w-sm">
    <CardHeader><CardTitle>NovelTea Studio</CardTitle><CardDescription>Sign in with a Git hosting account.</CardDescription></CardHeader>
    <CardContent className="grid gap-3">
      {providers.map(provider => <Button key={provider} disabled={busy} onClick={() => void signIn(provider)}><GitProviderIcon provider={provider} />Continue with {names[provider]}</Button>)}
      {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
    </CardContent>
  </Card></main>
}
