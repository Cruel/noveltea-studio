import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { browseRepositoryDirectories } from '../lib/studio.functions'
import { Button } from './ui/button'

export function RepositoryDirectoryBrowser({ repositoryId, ownerId, commit, onInitialize }: { repositoryId: string; ownerId: string; commit: string; onInitialize?: (path: string) => void }) {
  const [open, setOpen] = useState(false)
  const [path, setPath] = useState('')
  const [page, setPage] = useState(1)
  const query = useQuery({
    queryKey: ['repository-detail', repositoryId, ownerId, 'directory', commit, path, page],
    queryFn: () => browseRepositoryDirectories({ data: { repositoryId, commit, path, page } }),
    enabled: open, retry: false, refetchOnWindowFocus: false,
  })
  function navigate(next: string) { setPath(next); setPage(1) }
  const data = query.data
  return <div className="grid gap-2">
    <div><Button size="sm" variant="outline" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Hide directory browser' : 'Browse directories'}</Button></div>
    {open && <div className="grid gap-2 pl-2">
      <div className="flex items-center gap-2"><Button size="sm" variant="ghost" disabled={!path} onClick={() => navigate(path.split('/').slice(0, -1).join('/'))}>Up</Button>
        <span className="text-sm break-all">{path || '/'}</span></div>
      {query.isPending ? <p className="text-sm text-muted-foreground">Loading directories…</p>
        : !data || query.isError ? <p role="alert">Directory browsing failed. Retry.</p> : <>
        {data.status !== 'complete' && <p role="alert" className="text-sm text-muted-foreground">
          {data.status === 'stale' ? 'Revision changed. Refresh Repository discovery.' : data.status === 'denied' ? 'Directory access denied.' :
            data.status === 'rate-limited' ? 'Git host rate limit reached. Retry later.' : data.nextPage ? 'More directories may be available on the next page.' : 'Directory listing is incomplete.'}
        </p>}
        {data.directories.map(directory => <button type="button" key={directory} className="text-left text-sm text-primary break-all" onClick={() => navigate(directory)}>{directory.split('/').at(-1)}/</button>)}
        {data.status === 'complete' && !data.directories.length && <p className="text-sm text-muted-foreground">{page > 1 ? 'No subdirectories on this page.' : 'No subdirectories.'}</p>}
        <div className="flex gap-2">
          {page > 1 && <Button variant="outline" size="sm" onClick={() => setPage(page - 1)}>Previous page</Button>}
          {data.nextPage && data.nextPage <= 2000 && <Button variant="outline" size="sm" onClick={() => setPage(data.nextPage!)}>Next page</Button>}
          {data.status !== 'complete' && !data.nextPage && data.status !== 'stale' && <Button variant="outline" size="sm" onClick={() => void query.refetch()}>Retry</Button>}
        </div>
      </>}
      {onInitialize && data?.status === 'complete' && <div><Button variant="outline" size="sm" onClick={() => onInitialize(path ? path + '/story' : 'story')}>New Story in this directory</Button></div>}
      <p className="text-xs text-muted-foreground">Directory metadata only. Story initialization will verify the selected location separately.</p>
    </div>}
  </div>
}
