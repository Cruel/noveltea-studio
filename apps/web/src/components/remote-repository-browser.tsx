import { useState } from 'react'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Field, FieldLabel } from './ui/field'
import { Card, CardContent } from './ui/card'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'

export type StorySource = 'managed' | 'local' | 'github' | 'gitlab'
export const sourceLabels = { managed: 'Studio-managed repository', local: 'Local Git repository', github: 'GitHub', gitlab: 'GitLab' }
export type RepositoryChoice = { id: string; sourceKind: string; remoteFullName: string | null; localRepoPath: string | null; archivedAt: string | null; connectionState: string | null; defaultBranch?: string | null }
export type CreateStoryRequest = { title: string } & ({ sourceKind: 'managed'; storySubdir?: string } | { repositoryId: string; storySubdir: string; importLocal?: true; bootstrap?: { consent: true; branch?: string; abandonUncertain?: boolean } })

export function NewStoryForm({ repositories, onCreate, onCancel, busy, initialRepositoryId, initialSubdir }: {
  repositories: RepositoryChoice[]; onCreate: (request: CreateStoryRequest) => void; onCancel: () => void; busy: boolean; initialRepositoryId?: string; initialSubdir?: string
}) {
  const [title, setTitle] = useState('')
  const [repositoryId, setRepositoryId] = useState(initialRepositoryId ?? 'new-managed')
  const [storySubdir, setStorySubdir] = useState(initialSubdir ?? 'story')
  const [importLocal, setImportLocal] = useState(false)
  const [consent, setConsent] = useState(false)
  const [branch, setBranch] = useState('')
  const [abandon, setAbandon] = useState(false)
  const choices = repositories.filter(r => !r.archivedAt && (r.sourceKind !== 'remote' || r.connectionState === 'connected'))
  const selected = choices.find(r => r.id === repositoryId)
  const items = [{ value: 'new-managed', label: 'New Studio-managed repository' }, ...choices.map(r => ({ value: r.id, label: r.remoteFullName ?? r.localRepoPath ?? 'Studio-managed ' + r.id.slice(0, 8) }))]
  const remote = selected?.sourceKind === 'remote'
  const ready = !!title.trim() && (!!storySubdir.trim() || selected?.sourceKind === 'local' && importLocal) && (repositoryId === 'new-managed' || !!selected) && (!consent || !remote || !!branch.trim() || !!selected?.defaultBranch)
  return <Card size="sm"><CardContent><form className="grid gap-3" onSubmit={event => {
    event.preventDefault()
    if (!ready || busy) return
    onCreate(repositoryId === 'new-managed' ? { title, sourceKind: 'managed', ...(storySubdir === 'story' ? {} : { storySubdir }) } :
      { title, repositoryId, storySubdir, ...(selected?.sourceKind === 'local' && importLocal ? { importLocal: true as const } : {}), ...(remote && consent ? { bootstrap: { consent: true as const, ...(branch.trim() ? { branch: branch.trim() } : {}), ...(abandon ? { abandonUncertain: true } : {}) } } : {}) })
    if (abandon) { setAbandon(false); setConsent(false) }
  }}>
    <Field><FieldLabel htmlFor="new-story-title">Title</FieldLabel><Input id="new-story-title" autoFocus required maxLength={200} value={title} onChange={e => setTitle(e.target.value)} /></Field>
    <Field><FieldLabel id="repository-label">Repository</FieldLabel>
      <Select value={repositoryId} items={items} onValueChange={id => { if (id) { setRepositoryId(id); setStorySubdir('story'); setConsent(false); setImportLocal(false); setBranch(choices.find(r => r.id === id)?.defaultBranch ?? ''); setAbandon(false) } }}>
        <SelectTrigger aria-labelledby="repository-label"><SelectValue /></SelectTrigger>
        <SelectContent>{items.map(item => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}</SelectContent>
      </Select>
      <a href="/repos/add" className="text-sm text-primary">Add a repository</a>
    </Field>
    {remote && <p className="text-sm text-muted-foreground">New Story files stay local until Publication. To import an existing Story, <a className="text-primary" href={'/repos/' + selected.id}>open the Repository</a> and select a detected Story at its verified revision.</p>}
    {selected?.sourceKind === 'local' && <label className="flex items-start gap-2 text-sm">
      <input type="checkbox" checked={importLocal} onChange={e => setImportLocal(e.target.checked)} />Import existing local Story
    </label>}
    <Field><FieldLabel htmlFor="story-subdir">Story subdirectory{importLocal ? ' (optional)' : ''}</FieldLabel>
      <Input id="story-subdir" required={!importLocal} value={storySubdir} onChange={e => setStorySubdir(e.target.value)} placeholder="stories/my-story" />
      <p className="text-xs text-muted-foreground">{importLocal ? 'Choose a directory with canonical Story records; leave blank for repository root.' : 'Choose an absent or empty directory. Existing files will not be overwritten.'}</p></Field>
    {remote && <div className="grid gap-2">
      <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-1" checked={consent} onChange={e => { setConsent(e.target.checked); setAbandon(false) }} />
        <span>If the remote is genuinely empty, authorize one neutral initial commit on its default branch (no Story files). Other refs cannot be atomically locked across Git hosts.</span></label>
      {consent && <>
        <Field><FieldLabel htmlFor="bootstrap-branch">Initial branch</FieldLabel><Input id="bootstrap-branch" value={branch} onChange={e => setBranch(e.target.value)} placeholder={selected?.defaultBranch ?? 'main'} /></Field>
        <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-1" checked={abandon} onChange={e => setAbandon(e.target.checked)} />
          <span>Abandon a previous uncertain attempt only if the remote is still empty. A new confirmation will be required.</span></label>
      </>}
    </div>}
    <div className="flex items-center gap-1 flex-wrap"><Button type="submit" disabled={busy || !ready}>{busy ? 'Saving…' : importLocal ? 'Import' : 'Create'}</Button>
      <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button></div>
  </form></CardContent></Card>
}
