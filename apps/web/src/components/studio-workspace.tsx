import { useEffect, useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Archive, BookOpen, FolderGit2, Folder, GitBranch, GitFork, MessageSquare, Pencil, Plus, Settings, Trash2 } from 'lucide-react'
import { ThreadChat } from './thread-chat'
import { Button } from './ui/button'
import { SettingsPanel } from './settings-panel'
import { Inspector, type InspectorSelection } from './story-inspector'
import type { InspectorRevision } from '../lib/story-inspector'
import { archiveThread, createStory, createThread, deleteThread, getWorkspace, getRemoteRepositories, renameThread } from '../lib/studio.functions'

import { RemoteRepositoryBrowser, StorySourcePicker, sourceLabels, type StorySource } from './remote-repository-browser'
import { Input } from './ui/input'

type Workspace = Awaited<ReturnType<typeof getWorkspace>>
type Action = () => Promise<void>

export function StudioWorkspace() {
  const queryClient = useQueryClient()
  const { data, error, isPending } = useQuery({ queryKey: ['workspace'], queryFn: () => getWorkspace() })
  const [inspectorSelection, setInspectorSelection] = useState<InspectorSelection & { threadId: string }>()
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [threadSettingsId, setThreadSettingsId] = useState<string | null>(null)
  const [storyId, setStoryId] = useState('')
  const [threadId, setThreadId] = useState('')
  const [restoredSelection, setRestoredSelection] = useState(false)
  const [form, setForm] = useState<'story' | 'thread' | 'rename' | null>(null)
  const [name, setName] = useState('')
  const [sourceKind, setSourceKind] = useState<StorySource>('managed')
  const [remoteRepoId, setRemoteRepoId] = useState('')
  const [repoPath, setRepoPath] = useState('')
  const [storySubdir, setStorySubdir] = useState('')
  const [actionError, setActionError] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<Workspace['threads'][number] | null>(null)

  const remoteHost = sourceKind === 'github' || sourceKind === 'gitlab' ? sourceKind : undefined
  const repositories = useQuery({
    queryKey: ['remote-repositories', remoteHost],
    queryFn: () => getRemoteRepositories({ data: remoteHost! }),
    enabled: form === 'story' && !!remoteHost,
    retry: false,
  })
  function changeSource(source: StorySource) {
    setSourceKind(source); setRemoteRepoId(''); setStorySubdir(source === 'github' || source === 'gitlab' ? 'story' : '')
  }

  const story = data?.stories.find(s => s.id === storyId) ?? data?.stories[0]
  const threads = data?.threads.filter(t => t.storyId === story?.id) ?? []
  const thread = threads.find(t => t.id === threadId) ?? threads[0]

  // Preserve the selected Thread across a page reload, including an active
  // non-default Thread. The transcript itself is always fetched from the server.
  useEffect(() => {
    try {
      setStoryId(sessionStorage.getItem('studio.story') ?? '')
      setThreadId(sessionStorage.getItem('studio.thread') ?? '')
    } catch { /* Storage can be disabled in private browser contexts. */ }
    setRestoredSelection(true)
  }, [])
  useEffect(() => {
    if (!restoredSelection || !data) return
    try {
      sessionStorage.setItem('studio.story', story?.id ?? '')
      sessionStorage.setItem('studio.thread', thread?.id ?? '')
    } catch {}
  }, [restoredSelection, data, story?.id, thread?.id])


  const mutation = useMutation({
    mutationFn: (action: Action) => action(),
    onMutate: () => setActionError(''),
    onSuccess: async () => { await queryClient.invalidateQueries({ queryKey: ['workspace'] }); setForm(null); setDeleteTarget(null) },
    onError: e => setActionError(e instanceof Error ? e.message : 'Request failed'),
  })
  const busy = mutation.isPending

  function openForm(next: typeof form, initial = '') {
    if (next === 'story') changeSource('managed')
    setName(initial); setActionError(''); setDeleteTarget(null); setForm(next)
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    mutation.mutate(async () => {
      if (form === 'story') {
        const result = await createStory({ data: sourceKind === 'managed'
          ? { title: name, sourceKind }
          : sourceKind === 'local' ? { title: name, sourceKind, repoPath, storySubdir } : { title: name, sourceKind, remoteRepoId, storySubdir } })
        setStoryId(result.id); setThreadId('')
      } else if (form === 'thread' && story) {
        const result = await createThread({ data: { storyId: story.id, title: name } })
        setThreadId(result.id)
      } else if (form === 'rename' && thread) {
        await renameThread({ data: { id: thread.id, title: name } })
      }
    })
  }

  return <main className="workspace">
    <header className="topbar"><BookOpen size={19} /><strong>NovelTea Studio</strong><span className="muted">{data?.authMode === 'oauth' ? 'Authenticated workspace' : 'Local workspace'}</span>{data?.authMode === 'oauth' && <a href="/accounts" className="text-primary">Connected Git Accounts</a>}<Button variant="ghost" aria-label="Settings" onClick={() => { setSettingsOpen(v => !v); setThreadSettingsId(null) }}><Settings />Settings</Button></header>
    {settingsOpen ? <SettingsPanel onClose={() => setSettingsOpen(false)} /> : <div className="panes">
      <section className="conversation" aria-label="Story and Thread workspace">
        <aside className="sidebar">
          <div className="section-heading"><span>Stories</span><Button size="icon-sm" variant="ghost" aria-label="New Story" disabled={busy} onClick={() => openForm('story')}><Plus /></Button></div>
          {data?.stories.map(s => <button key={s.id} className="navigation" aria-description={s.sourceKind === 'managed' ? 'Studio-managed repository' : s.sourceKind === 'local' ? 'Connected local repository' : 'Connected ' + sourceLabels[s.sourceKind as StorySource] + ' repository'} aria-current={story?.id === s.id ? 'true' : undefined}
            disabled={busy} onClick={() => { setStoryId(s.id); setThreadSettingsId(null); setThreadId(''); setForm(null); setDeleteTarget(null) }}>{s.sourceKind !== 'managed' ? <FolderGit2 size={16} aria-hidden="true" /> : <Folder size={16} aria-hidden="true" />}<span>{s.title}</span><small className="nav-badge" title={s.sourceKind === 'managed' ? 'Studio-managed repository' : s.sourceKind === 'local' ? 'Connected local repository' : 'Connected ' + sourceLabels[s.sourceKind as StorySource] + ' repository'} aria-hidden="true">{s.sourceKind === 'managed' ? 'Managed' : s.sourceKind === 'local' ? 'Local' : sourceLabels[s.sourceKind as StorySource]}</small></button>)}
          {!data?.stories.length && <p className="hint">Create or connect a Story to begin.</p>}
          <div className="section-heading thread-heading"><span>Threads</span><Button size="icon-sm" variant="ghost" aria-label="New Thread" disabled={busy || !story} onClick={() => openForm('thread')}><Plus /></Button></div>
          {threads.map(t => <button key={t.id} className="navigation" aria-description={t.parentThreadId ? 'Forked Thread' : undefined} aria-current={thread?.id === t.id ? 'true' : undefined}
            disabled={busy} onClick={() => { setThreadId(t.id); setThreadSettingsId(null); setForm(null); setDeleteTarget(null) }}><GitBranch size={15} aria-hidden="true" /><span>{t.title}</span>{t.parentThreadId && <small className="nav-badge" title="Forked Thread" aria-hidden="true"><GitFork size={12} />Fork</small>}</button>)}
        </aside>
        <section className="chat" aria-label="Chat">
          <div className="chat-header"><div><strong>{thread?.title ?? 'No Thread selected'}</strong><div className="muted">{story?.title ?? 'Story workspace'}</div></div>
            {thread && <div className="actions">
              <Button variant="ghost" size="sm" aria-label="Thread settings" onClick={() => setThreadSettingsId(v => v === thread.id ? null : thread.id)}><Settings />{thread.defaultMode === 'autonomous' ? 'Autonomous' : 'Collaborative'}</Button>
              <Button variant="ghost" size="icon-sm" aria-label="Rename Thread" disabled={busy} onClick={() => openForm('rename', thread.title)}><Pencil /></Button>
              <Button variant="ghost" size="icon-sm" aria-label="Archive Thread" disabled={busy} onClick={() => mutation.mutate(() => archiveThread({ data: thread.id }))}><Archive /></Button>
              <Button variant="ghost" size="icon-sm" aria-label="Delete Thread" disabled={busy} onClick={() => { setDeleteTarget(thread); setForm(null) }}><Trash2 /></Button>
            </div>}
          </div>
          {thread && threadSettingsId === thread.id && <SettingsPanel key={thread.id} threadId={thread.id} onClose={() => setThreadSettingsId(null)} />}
          {isPending && <p className="hint">Loading workspace…</p>}
          {error && <p role="alert">{error.message}</p>}
          {actionError && <p className="error" role="alert">{actionError}</p>}
          {form && <form className="editor" onSubmit={submit}>
            <h2>{form === 'story' ? 'New Story' : form === 'thread' ? 'New Thread' : 'Rename Thread'}</h2>
            {form === 'story' && <StorySourcePicker value={sourceKind} local={data?.authMode !== 'oauth'} hosts={data?.gitHosts ?? []} onChange={changeSource} />}
            <label>Title<Input autoFocus required maxLength={200} value={name} onChange={e => setName(e.target.value)} /></label>
            {form === 'story' && remoteHost && <RemoteRepositoryBrowser repositories={repositories.data ?? []} repositoryId={remoteRepoId}
              onRepository={setRemoteRepoId} subdir={storySubdir} onSubdir={setStorySubdir} loading={repositories.isPending}
              error={repositories.error ? 'Unable to load repositories. Reconnect your Git account if needed.' : undefined} />}
            {form === 'story' && sourceKind === 'local' && <>
              <label>Absolute repository path<input required value={repoPath} onChange={e => setRepoPath(e.target.value)} placeholder="/home/author/my-story" /></label>
              <label>Story subdirectory (optional)<input value={storySubdir} onChange={e => setStorySubdir(e.target.value)} placeholder="story" /></label>
            </>}
            <div className="actions"><Button type="submit" disabled={busy || !name.trim() || (form === 'story' && !!remoteHost && (!remoteRepoId || !storySubdir.trim()))}>{busy ? 'Saving…' : form === 'rename' ? 'Save' : 'Create'}</Button>
              <Button type="button" variant="ghost" disabled={busy} onClick={() => setForm(null)}>Cancel</Button></div>
          </form>}
          {deleteTarget && <div className="editor" role="alertdialog" aria-label="Delete Thread">
            <h2>Delete {deleteTarget.title}?</h2><p>Remove this Thread, its linked worktree, and execution checkpoints. Committed Git history is preserved. Uncommitted changes must be resolved first.</p>
            <div className="actions"><Button variant="destructive" disabled={busy} onClick={() => mutation.mutate(() => deleteThread({ data: deleteTarget.id }))}>Delete Thread</Button>
            <Button variant="ghost" disabled={busy} onClick={() => setDeleteTarget(null)}>Cancel</Button></div>
          </div>}
          {thread && threadSettingsId === thread.id ? null : thread ? <ThreadChat key={thread.id} threadId={thread.id} openDiff={(revision: InspectorRevision) => setInspectorSelection({ threadId: thread.id, tab: 'diff', revision })} /> :
            <div className="transcript"><div className="empty"><MessageSquare size={26} /><strong>Select or create a Story</strong>
              <p>Each Thread evolves its own Story revision.</p></div></div>}
        </section>
      </section>
      <section className="inspector" aria-label="Story inspector"><Inspector key={thread?.id} threadId={thread?.id} selection={inspectorSelection?.threadId === thread?.id ? inspectorSelection : undefined} onForked={async id => { await queryClient.invalidateQueries({ queryKey: ['workspace'] }); setThreadId(id) }} /></section>
    </div>}
  </main>
}
