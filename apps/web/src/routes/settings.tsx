import { createFileRoute, redirect, Link } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { workspaceDestination, workspaceReturnPath } from '../lib/workspace-path'
import { getAuthStatus } from '../lib/auth.functions'
import { getSettings, saveSettings } from '../lib/studio.functions'
import { StudioShell } from '../components/studio-shell'
import { OwnerSettingsForm, WorkspaceSettingsTabs, type SettingsSection } from '../components/settings-panel'
import { GitAuthorizationSettings } from '../components/git-authorization-settings'
import { Alert, AlertDescription } from '../components/ui/alert'
import { PanelSkeleton } from '../components/ui/panel-skeleton'
import { Button } from '../components/ui/button'
import type { OwnerSettings } from '../lib/settings'

const sections: SettingsSection[] = ['roles', 'credentials', 'appearance', 'login', 'git']
export const Route = createFileRoute('/settings')({
  validateSearch: (search: Record<string, unknown>): { section?: SettingsSection; error?: string; gitResult?: string; returnTo?: string } => ({
    returnTo: workspaceReturnPath(search.returnTo) === '/' ? undefined : workspaceReturnPath(search.returnTo),
    section: sections.includes(search.section as SettingsSection) ? search.section as SettingsSection : undefined,
    error: typeof search.error === 'string' ? search.error : undefined,
    gitResult: search.gitResult === 'failed' || search.gitResult === 'connected' ? search.gitResult : undefined,
  }),
  loader: async () => {
    const status = await getAuthStatus()
    if (!status.user) throw redirect({ to: '/login' })
    return { user: status.user, authMode: status.mode }
  },
  component: SettingsPage,
})

function SettingsPage() {
  const { user, authMode } = Route.useLoaderData()
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const destination = workspaceDestination(search.returnTo)
  const client = useQueryClient()
  const owner = useQuery({ queryKey: ['settings'], queryFn: () => getSettings(), staleTime: 0 })
  const [saved, setSaved] = useState(false)
  const save = useMutation({
    mutationFn: (value: OwnerSettings) => saveSettings({ data: value }),
    onSuccess: async () => { await client.invalidateQueries({ queryKey: ['settings'] }); setSaved(true) },
  })
  const section = authMode === 'local' && search.section !== 'appearance' ? 'roles' : search.section ?? 'roles'
  const form = owner.error && !owner.data
    ? <Alert variant="destructive"><AlertDescription>Unable to load role settings. <Button variant="outline" size="sm" onClick={() => void owner.refetch()}>Retry</Button></AlertDescription></Alert>
    : !owner.data ? <PanelSkeleton label="Loading settings…" />
      : <OwnerSettingsForm initial={owner.data.settings} catalog={owner.data.catalog} onSave={async value => { setSaved(false); await save.mutateAsync(value) }}
          onCancel={() => void navigate(destination)} onRefresh={async () => (await owner.refetch({ throwOnError: true })).data?.settings} />
  return <StudioShell user={user} authMode={authMode}>
    <main aria-label="Settings" className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
      <div className="mx-auto grid w-full max-w-3xl content-start gap-4">
        <div className="flex items-center justify-between gap-2"><h1 className="text-xl font-semibold">Settings</h1><Link {...destination} preload={false} className="text-sm text-primary">Back to workspace</Link></div>
        {saved && <p role="status" className="text-sm">Settings saved.</p>}
        <WorkspaceSettingsTabs authMode={authMode} section={section} onSectionChange={value => void navigate({ search: previous => ({ ...previous, section: value }), replace: true })}
          onCredentialsChanged={async () => { await owner.refetch() }}
          login={<GitAuthorizationSettings section="login" callbackError={search.error} />}
          git={<GitAuthorizationSettings section="git" callbackError={search.error} result={search.gitResult} />}>
          {form}
        </WorkspaceSettingsTabs>
      </div>
    </main>
  </StudioShell>
}
