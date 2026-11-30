import { useState } from 'react'
import { Link } from '@tanstack/react-router'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { GitProviderIcon } from './git-provider-icon'
import type { discoverRepositories, getRepositoryCatalog } from '../lib/studio.functions'

type Catalog = Awaited<ReturnType<typeof getRepositoryCatalog>>
type Discovery = Awaited<ReturnType<typeof discoverRepositories>>
export function repositoryName(row: Pick<Catalog[number], 'sourceKind' | 'remoteFullName' | 'localRepoPath' | 'id'>) {
  return row.remoteFullName ?? row.localRepoPath ?? (row.sourceKind === 'managed' ? 'Studio-managed ' + row.id.slice(0, 8) : row.id)
}
export function RepositoryList({ repositories }: { repositories: Catalog }) {
  const [showArchives, setShowArchives] = useState(false)
  const visible = repositories.filter(row => showArchives || !row.archivedAt)
  return <div className="divide-y divide-border">
    <div className="flex justify-end"><Button size="sm" variant="ghost" aria-pressed={showArchives} onClick={() => setShowArchives(v => !v)}>{showArchives ? 'Hide archives' : 'Show archives'}</Button></div>
    {!visible.length && <p className="py-4 text-muted-foreground">No registered repositories. Add a repository or create a managed Story.</p>}
    {visible.map(row => <Link key={row.id} to="/repos/$repositoryId" params={{ repositoryId: row.id }} className="flex items-center gap-3 py-3 text-foreground no-underline hover:bg-muted/50">
      {row.provider && <GitProviderIcon provider={row.provider as 'github' | 'gitlab'} />}
      <span className="min-w-0 flex-1 truncate">{repositoryName(row)}</span>
      <span className="text-xs text-muted-foreground">{row.sourceKind === 'remote' ? row.provider : row.sourceKind}</span>
      <span className="text-xs">{row.archivedAt ? 'Archived' : row.sourceKind !== 'remote' ? 'Registered' : row.connectionState === 'connected' ? 'Connected' : 'Authorization needed'}</span>
    </Link>)}
  </div>
}
export function RepositoryCandidates({ discovery, busy, register }: {
  discovery: Discovery; busy: boolean; register: (provider: 'github' | 'gitlab', remoteId: string, connectionId: string) => void
}) {
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const [bindings, setBindings] = useState<Record<string, string>>({})
  const filtered = discovery.candidates.filter(r => (r.name + ' ' + r.provider).toLowerCase().includes(search.trim().toLowerCase()))
  const pages = Math.max(1, Math.ceil(filtered.length / 25))
  const current = Math.min(page, pages)
  return <div className="grid gap-3">
    {discovery.warnings.map(w => <p key={w.connectionId} role="alert" className="text-sm text-destructive">{w.label}: {w.message}</p>)}
    <Input aria-label="Search repositories" placeholder="Search repositories…" value={search} onChange={e => { setSearch(e.target.value); setPage(1) }} />
    <div className="divide-y divide-border">{filtered.slice((current - 1) * 25, current * 25).map(r => {
      const key = r.provider + ':' + r.remoteId
      const binding = r.connections.length === 1 ? r.connections[0]!.id : r.connections.some(c => c.id === bindings[key]) ? bindings[key]! : ''
      return <div key={key} className="flex flex-wrap items-center gap-2 py-3">
        <GitProviderIcon provider={r.provider} /><div className="min-w-0 flex-1"><div className="truncate">{r.name}</div><div className="text-xs text-muted-foreground">{r.defaultBranch || 'No default branch'}</div></div>
        {r.registeredId ? <Link to="/repos/$repositoryId" params={{ repositoryId: r.registeredId }} className="text-sm">Registered</Link> : <>
          {r.connections.length > 1 && <select aria-label={'Git identity for ' + r.name} className="rounded-md border bg-background p-1 text-sm" value={binding}
            onChange={e => setBindings(old => ({ ...old, [key]: e.target.value }))}><option value="">Choose Git identity</option>{r.connections.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}</select>}
          <Button size="sm" disabled={busy || !binding} onClick={() => register(r.provider, r.remoteId, binding)}>Add</Button>
        </>}
      </div>
    })}</div>
    {!filtered.length && <p className="text-muted-foreground">No matching repositories. Check your Git connections and provider permissions.</p>}
    {pages > 1 && <div className="flex items-center justify-between"><Button size="sm" variant="outline" disabled={current === 1} onClick={() => setPage(current - 1)}>Previous</Button>
      <span className="text-sm">Page {current} of {pages}</span><Button size="sm" variant="outline" disabled={current === pages} onClick={() => setPage(current + 1)}>Next</Button></div>}
  </div>
}
