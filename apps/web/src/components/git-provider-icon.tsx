import { siGithub, siGitlab } from 'simple-icons'
import type { GitProvider } from '../lib/auth-config'

/** Decorative beside the provider name; use the current theme's foreground. */
export function GitProviderIcon({ provider }: { provider: GitProvider }) {
  const icon = provider === 'github' ? siGithub : siGitlab
  return <svg aria-hidden="true" viewBox="0 0 24 24" className="size-4 shrink-0 fill-current"><path d={icon.path} /></svg>
}
