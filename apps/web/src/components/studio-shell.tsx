import { useState, type ReactNode } from 'react'
import { Link, useLocation } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { Avatar } from '@base-ui/react/avatar'
import { Menu } from '@base-ui/react/menu'
import { BookOpen, FolderGit2, House, LogOut, Settings } from 'lucide-react'
import { workspaceReturnPath } from '../lib/workspace-path'
import { createAuthClient } from 'better-auth/react'
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator } from './ui/dropdown-menu'

import { OwnerActivity } from './owner-activity'

const auth = createAuthClient()
type Identity = { id: string; name: string; email: string; image?: string | null }

type ShellProps = { user: Identity; authMode: 'local' | 'oauth' } & (
  { workspace?: false; children: ReactNode } |
  { workspace: true; children: (navigation: (compact: boolean) => ReactNode) => ReactNode }
)

export function StudioShell(props: ShellProps) {
  const { user, authMode } = props
  const queryClient = useQueryClient()
  const returnTo = useLocation({ select: location => workspaceReturnPath(location.pathname) })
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
  function account(workspace = false, compact = false) {
    return <DropdownMenu>
        <DropdownMenuTrigger aria-label="Account" disabled={signingOut}
          className="shrink-0 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background">
          <Avatar.Root className="relative flex size-7 overflow-hidden rounded-full bg-muted text-muted-foreground">
            {authMode === 'oauth' && user.image && <Avatar.Image src={user.image} alt="" referrerPolicy="no-referrer" className="size-full object-cover" />}
            <Avatar.Fallback className="flex size-full items-center justify-center text-xs font-semibold" delay={0}>{initials}</Avatar.Fallback>
          </Avatar.Root>
        </DropdownMenuTrigger>
        <DropdownMenuContent side={workspace ? (compact ? 'right' : 'top') : 'bottom'} align={workspace ? 'start' : 'end'} className="w-64 max-w-[calc(100vw-1rem)] motion-reduce:animate-none motion-reduce:transition-none">
          <div className="min-w-0 px-2 py-1.5">
            <p className="truncate font-medium" title={user.name}>{user.name || (authMode === 'local' ? 'Local workspace' : user.email)}</p>
            <p className="truncate text-xs text-muted-foreground" title={authMode === 'oauth' ? user.email : undefined}>{authMode === 'local' ? 'Local workspace' : user.email}</p>
          </div>
          <DropdownMenuSeparator />
          <Menu.LinkItem render={<Link to="/settings" search={returnTo === '/' ? {} : { returnTo }} />} className="flex items-center gap-1.5 rounded-md px-1.5 py-1 text-sm outline-none focus:bg-accent"><Settings className="size-4" />Settings</Menu.LinkItem>
          {authMode === 'oauth' && <>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" disabled={signingOut} onClick={() => void signOut()}><LogOut />Sign out</DropdownMenuItem>
          </>}
        </DropdownMenuContent>
      </DropdownMenu>
  }
  function navigation(compact: boolean) {
    return <nav aria-label="Studio navigation" className="sidebar-rail group/rail flex-none grid gap-0.5 p-1.5 border-t border-border min-w-0 text-[length:var(--chrome-size)]" data-compact={compact}>
      <Link to="/" className="rail-link flex items-center gap-2 min-w-0 min-h-[var(--row-height)] rounded-[5px] px-1.5 no-underline hover:bg-[var(--sidebar-selection)] [&_svg]:size-4 [&_svg]:shrink-0 group-data-[compact=true]/rail:justify-center group-data-[compact=true]/rail:px-0" aria-label="Dashboard" title="Dashboard"><House />{!compact && <span>Dashboard</span>}</Link>
      <Link to="/repos" className="rail-link flex items-center gap-2 min-w-0 min-h-[var(--row-height)] rounded-[5px] px-1.5 no-underline hover:bg-[var(--sidebar-selection)] [&_svg]:size-4 [&_svg]:shrink-0 group-data-[compact=true]/rail:justify-center group-data-[compact=true]/rail:px-0" aria-label="Repositories" title="Repositories"><FolderGit2 />{!compact && <span>Repositories</span>}</Link>
      <div className="rail-account flex items-center gap-2 min-w-0 min-h-[var(--row-height)] rounded-[5px] group-data-[compact=true]/rail:justify-center group-data-[compact=true]/rail:px-0">{account(true, compact)}{!compact && <span className="truncate text-muted-foreground">{user.name || (authMode === 'local' ? 'Local workspace' : user.email)}</span>}</div>
    </nav>
  }
  return <div className="studio-shell h-dvh flex flex-col overflow-hidden">
    {!props.workspace && <header className="studio-header flex flex-none items-center min-w-0 h-[var(--pane-header-height)] border-b border-border text-[length:var(--chrome-size)] justify-between gap-3 px-3 max-[900px]:px-2.5">
      <Link to="/" className="flex min-w-0 items-center gap-2 rounded-sm font-semibold no-underline text-foreground" aria-label="NovelTea Studio home">
        <BookOpen className="size-4 shrink-0" aria-hidden="true" /><span className="truncate">NovelTea Studio</span>
      </Link>
      <Link to="/repos" className="ml-auto text-muted-foreground hover:text-foreground">Repositories</Link>
      {account()}
    </header>}
    {error && <p role="alert" className="shrink-0 px-4 py-2 text-destructive">{error}</p>}
    <OwnerActivity ownerId={user.id}>{props.workspace ? props.children(navigation) : props.children}</OwnerActivity>
  </div>
}
