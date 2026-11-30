import { useState } from 'react'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Field, FieldLabel } from './ui/field'
import { Card, CardContent } from './ui/card'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'

export type StorySource = 'managed' | 'local' | 'github' | 'gitlab'
export const sourceLabels = { managed: 'Studio-managed repository', local: 'Local Git repository', github: 'GitHub', gitlab: 'GitLab' }
export type RepositoryChoice = { id: string; sourceKind: string; remoteFullName: string | null; localRepoPath: string | null; archivedAt: string | null; connectionState: string | null }
export type CreateStoryRequest = { title: string } & ({ sourceKind: 'managed' } | { repositoryId: string; storySubdir: string })

export function NewStoryForm({ repositories, onCreate, onCancel, busy }: {
  repositories: RepositoryChoice[]; onCreate: (request: CreateStoryRequest) => void; onCancel: () => void; busy: boolean
}) {
  const [title, setTitle] = useState('')
  const [repositoryId, setRepositoryId] = useState('new-managed')
  const [storySubdir, setStorySubdir] = useState('story')
  const choices = repositories.filter(r => !r.archivedAt && (r.sourceKind !== 'remote' || r.connectionState === 'connected'))
  const selected = choices.find(r => r.id === repositoryId)
  const items = [{ value: 'new-managed', label: 'New Studio-managed repository' }, ...choices.map(r => ({ value: r.id, label: r.remoteFullName ?? r.localRepoPath ?? 'Studio-managed ' + r.id.slice(0, 8) }))]
  const remote = selected?.sourceKind === 'remote'
  const ready = !remote && !!title.trim() && (repositoryId === 'new-managed' || !!selected && (selected.sourceKind === 'local' || !!storySubdir.trim()))
  return <Card size="sm"><CardContent><form className="grid gap-3" onSubmit={event => {
    event.preventDefault()
    if (!ready || busy) return
    onCreate(repositoryId === 'new-managed' ? { title, sourceKind: 'managed' } : { title, repositoryId, storySubdir })
  }}>
    <Field><FieldLabel htmlFor="new-story-title">Title</FieldLabel><Input id="new-story-title" autoFocus required maxLength={200} value={title} onChange={e => setTitle(e.target.value)} /></Field>
    <Field><FieldLabel id="repository-label">Repository</FieldLabel>
      <Select value={repositoryId} items={items} onValueChange={id => { if (id) { setRepositoryId(id); setStorySubdir(choices.find(r => r.id === id)?.sourceKind === 'local' ? '' : 'story') } }}>
        <SelectTrigger aria-labelledby="repository-label"><SelectValue /></SelectTrigger>
        <SelectContent>{items.map(item => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}</SelectContent>
      </Select>
      <a href="/repos/add" className="text-sm text-primary">Add a repository</a>
    </Field>
    {remote && <p className="text-sm text-muted-foreground">To import an existing Story, <a className="text-primary" href={'/repos/' + selected.id}>open the Repository</a> and select a detected Story at its verified revision.</p>}
    {selected && !remote && <Field><FieldLabel htmlFor="story-subdir">Story subdirectory{selected.sourceKind === 'local' ? ' (optional)' : ''}</FieldLabel>
      <Input id="story-subdir" value={storySubdir} onChange={e => setStorySubdir(e.target.value)} /></Field>}
    <div className="actions"><Button type="submit" disabled={busy || !ready}>{busy ? 'Saving…' : 'Create'}</Button>
      <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button></div>
  </form></CardContent></Card>
}
