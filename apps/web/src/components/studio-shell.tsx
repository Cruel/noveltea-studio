import { useRef, useState, type ReactNode } from 'react'
import { Link } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { Avatar } from '@base-ui/react/avatar'
import { Menu } from '@base-ui/react/menu'
import { BookOpen, LogOut, Settings, UserRound } from 'lucide-react'
import { createAuthClient } from 'better-auth/react'
import { SettingsOverlay } from './settings-panel'
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator } from './ui/dropdown-menu'

const auth = createAuthClient()
type Identity = { name: string; email: string; image?: string | null }

export function StudioShell({ user, authMode, children }: {
  user: Identity; authMode: 'local' | 'oauth'; children: ReactNode
}) {
  const queryClient = useQueryClient()
  const trigger = useRef<HTMLButtonElement>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [signingOut, setSigningOut] = useState(false)
  const [error, setError] = useState('')
  const initials = user.name.trim().split(/\s+/).slice(0, 2).map(part => part.charAt(0)).join('').toUpperCase()
    || user.email.charAt(0).toUpperCase() || '?'
  async function signOut() {
    if (signingOut) return
    setSigningOut(true); setError('')
    try {
      const result = await auth.signOut()
      if (result.error) throw new Error('Sign out failed')
      await queryClient.cancelQueries()
      queryClient.clear()
      try {
        sessionStorage.removeItem('studio.story')
        sessionStorage.removeItem('studio.thread')
      } catch { /* Storage may be disabled. */ }
      // Replace the authenticated document, including router cache and live subscriptions.
      window.location.replace('/login')
    } catch {
      setError('Unable to sign out. Try again.')
      setSigningOut(false)
    }
  }
  return <div className="studio-shell">
    <header className="studio-header">
      <Link to="/" className="flex min-w-0 items-center gap-2 rounded-sm font-semibold no-underline text-foreground" aria-label="NovelTea Studio home">
        <BookOpen className="size-5 shrink-0" aria-hidden="true" /><span className="truncate">NovelTea Studio</span>
      </Link>
      <DropdownMenu>
        <DropdownMenuTrigger ref={trigger} aria-label="Account" disabled={signingOut}
          className="shrink-0 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background">
          <Avatar.Root className="relative flex size-8 overflow-hidden rounded-full bg-muted text-muted-foreground">
            {authMode === 'oauth' && user.image && <Avatar.Image src={user.image} alt="" referrerPolicy="no-referrer" className="size-full object-cover" />}
            <Avatar.Fallback className="flex size-full items-center justify-center text-xs font-semibold" delay={0}>{initials}</Avatar.Fallback>
          </Avatar.Root>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-64 max-w-[calc(100vw-1rem)] motion-reduce:animate-none motion-reduce:transition-none">
          <div className="min-w-0 px-2 py-1.5">
            <p className="truncate font-medium" title={user.name}>{user.name || (authMode === 'local' ? 'Local workspace' : user.email)}</p>
            <p className="truncate text-xs text-muted-foreground" title={authMode === 'oauth' ? user.email : undefined}>{authMode === 'local' ? 'Local workspace' : user.email}</p>
          </div>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => setSettingsOpen(true)}><Settings />Settings</DropdownMenuItem>
          {authMode === 'oauth' && <>
            <Menu.LinkItem render={<Link to="/accounts" />} className="flex items-center gap-1.5 rounded-md px-1.5 py-1 text-sm outline-none focus:bg-accent"><UserRound className="size-4 shrink-0" />Connected Git Accounts</Menu.LinkItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" disabled={signingOut} onClick={() => void signOut()}><LogOut />Sign out</DropdownMenuItem>
          </>}
        </DropdownMenuContent>
      </DropdownMenu>
    </header>
    {error && <p role="alert" className="shrink-0 px-4 py-2 text-destructive">{error}</p>}
    {children}
    <SettingsOverlay open={settingsOpen} authMode={authMode} trigger={trigger} onClose={() => setSettingsOpen(false)} />
  </div>
}
