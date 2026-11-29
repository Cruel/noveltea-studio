import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CircleUserRound, Archive, BookOpen, FolderGit2, Folder, GitBranch, GitFork, MessageSquare, Pencil, Plus, Settings, Trash2 } from 'lucide-react'
import { PublishSheet } from './publish-sheet'
import { getThreadView } from '../lib/turn-client'
import { ThreadChat } from './thread-chat'
import { Button } from './ui/button'
import { SettingsOverlay } from './settings-panel'
import { Inspector, type InspectorSelection } from './story-inspector'
import type { InspectorRevision, TraceHighlight } from '../lib/story-inspector'
import { archiveThread, createStory, createThread, deleteThread, getWorkspace, getRemoteRepositories, renameThread } from '../lib/studio.functions'

import { NewStoryForm, sourceLabels, type StorySource } from './remote-repository-browser'
import { Input } from './ui/input'
import { Field, FieldLabel } from './ui/field'
import { Link } from '@tanstack/react-router'
import { createAuthClient } from 'better-auth/react'
import { WorkspaceLayout } from './workspace-layout'
import { IconButton } from './ui/icon-button'
import { Dialog, DialogContent, DialogTitle } from './ui/dialog'
import { DeleteThreadDialog } from './delete-thread-dialog'
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from './ui/dropdown-menu'
import { Menu } from '@base-ui/react/menu'
import { Skeleton } from './ui/skeleton'

const auth = createAuthClient()

type Workspace = Awaited<ReturnType<typeof getWorkspace>>
type Action = () => Promise<void>

export function StudioWorkspace() {
  const queryClient = useQueryClient()
  const { data, error, isPending } = useQuery({ queryKey: ['workspace'], queryFn: () => getWorkspace() })
  const [inspectorSelection, setInspectorSelection] = useState<InspectorSelection>()
  const [traceHighlight, setTraceHighlight] = useState<TraceHighlight | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [threadSettingsId, setThreadSettingsId] = useState<string | null>(null)
  const [storyId, setStoryId] = useState('')
  const [threadId, setThreadId] = useState('')
  const [restoredSelection, setRestoredSelection] = useState(false)
  const [form, setForm] = useState<'story' | 'thread' | 'rename' | null>(null)
  const [name, setName] = useState('')
  const [actionError, setActionError] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<Workspace['threads'][number] | null>(null)

  const story = data?.stories.find(s => s.id === storyId) ?? data?.stories[0]
  const threads = data?.threads.filter(t => t.storyId === story?.id) ?? []
  const thread = threads.find(t => t.id === threadId) ?? threads[0]
  useEffect(() => {
    setTraceHighlight(null)
    setInspectorSelection(current => current?.threadId === thread?.id ? current : undefined)
  }, [thread?.id])
  // Observe the existing ThreadChat query without issuing another request.
  const threadView = useQuery({ queryKey: ['thread', thread?.id], enabled: false,
    queryFn: ({ signal }) => getThreadView(thread!.id, false, signal) }).data
  const publicationDisabled = !!threadView?.busy || !!threadView?.inspection &&
    !['completed', 'cancelled'].includes(threadView.inspection.status)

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
  const deleteTrigger = useRef<HTMLButtonElement>(null)
  const settingsTrigger = useRef<HTMLButtonElement>(null)
  const threadSettingsTrigger = useRef<HTMLButtonElement>(null)

  function openForm(next: typeof form, initial = '') {
    setName(initial); setActionError(''); setDeleteTarget(null); setForm(next)
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    mutation.mutate(async () => {
      if (form === 'thread' && story) {
        const result = await createThread({ data: { storyId: story.id, title: name } })
        setThreadId(result.id)
      } else if (form === 'rename' && thread) {
        await renameThread({ data: { id: thread.id, title: name } })
      }
    })
  }

  return <main className="workspace">
    <header className="topbar"><BookOpen size={19} /><strong>NovelTea Studio</strong><span className="muted">{data?.authMode === 'oauth' ? 'Authenticated workspace' : 'Local workspace'}</span>
      <Button ref={settingsTrigger} variant="ghost" aria-label="Settings" onClick={() => { setSettingsOpen(true); setThreadSettingsId(null) }}><Settings />Settings</Button>
      {data?.authMode === 'oauth' && <DropdownMenu>
        <DropdownMenuTrigger render={<IconButton label="Account"><CircleUserRound /></IconButton>} />
        <DropdownMenuContent align="end" className="min-w-48 w-max">
          <Menu.LinkItem render={<Link to="/accounts" />} className="block rounded-md px-2 py-1.5 text-sm outline-none focus:bg-accent">Connected Git Accounts</Menu.LinkItem>
          <DropdownMenuItem onClick={async () => {
            try { const result = await auth.signOut(); if (result.error) throw new Error('Unable to sign out.'); window.location.assign('/login') }
            catch { setActionError('Unable to sign out.') }
          }}>Sign out</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>}
    </header>
    <WorkspaceLayout inspectorRequest={inspectorSelection?.threadId === thread?.id ? inspectorSelection : undefined} sidebar={close => <>
          <div className="section-heading"><span>Stories</span><IconButton label="New Story" disabled={busy} onClick={() => { close(); openForm('story') }}><Plus /></IconButton></div>
          {data?.stories.map(s => <button key={s.id} className="navigation" aria-description={s.sourceKind === 'managed' ? 'Studio-managed repository' : s.sourceKind === 'local' ? 'Connected local repository' : 'Connected ' + sourceLabels[s.sourceKind as StorySource] + ' repository'} aria-current={story?.id === s.id ? 'true' : undefined}
            disabled={busy} onClick={() => { close(); setStoryId(s.id); setThreadSettingsId(null); setThreadId(''); setForm(null); setDeleteTarget(null) }}>{s.sourceKind !== 'managed' ? <FolderGit2 size={16} aria-hidden="true" /> : <Folder size={16} aria-hidden="true" />}<span>{s.title}</span><small className="nav-badge" title={s.sourceKind === 'managed' ? 'Studio-managed repository' : s.sourceKind === 'local' ? 'Connected local repository' : 'Connected ' + sourceLabels[s.sourceKind as StorySource] + ' repository'} aria-hidden="true">{s.sourceKind === 'managed' ? 'Managed' : s.sourceKind === 'local' ? 'Local' : sourceLabels[s.sourceKind as StorySource]}</small></button>)}
          {!data?.stories.length && <p className="hint">Create or connect a Story to begin.</p>}
          <div className="section-heading thread-heading"><span>Threads</span><IconButton label="New Thread" disabled={busy || !story} onClick={() => { close(); openForm('thread') }}><Plus /></IconButton></div>
          {threads.map(t => <button key={t.id} className="navigation" aria-description={t.parentThreadId ? 'Forked Thread' : undefined} aria-current={thread?.id === t.id ? 'true' : undefined}
            disabled={busy} onClick={() => { close(); setThreadId(t.id); setThreadSettingsId(null); setForm(null); setDeleteTarget(null) }}><GitBranch size={15} aria-hidden="true" /><span>{t.title}</span>{t.parentThreadId && <small className="nav-badge" title="Forked Thread" aria-hidden="true"><GitFork size={12} />Fork</small>}</button>)}
        </>} chat={<>
          <div className="chat-header"><div><strong>{thread?.title ?? 'No Thread selected'}</strong><div className="muted">{story?.title ?? 'Story workspace'}</div></div>
            {thread && <div className="actions">
              {(story?.sourceKind === 'github' || story?.sourceKind === 'gitlab') &&
                <PublishSheet key={thread.id} threadId={thread.id} provider={story.sourceKind} disabled={busy || publicationDisabled} />}
              <Button ref={threadSettingsTrigger} variant="ghost" size="sm" aria-label="Thread settings" onClick={() => setThreadSettingsId(v => v === thread.id ? null : thread.id)}><Settings />{thread.defaultMode === 'autonomous' ? 'Autonomous' : 'Collaborative'}</Button>
              <IconButton label="Rename Thread" disabled={busy} onClick={() => openForm('rename', thread.title)}><Pencil /></IconButton>
              <IconButton label="Archive Thread" disabled={busy} onClick={() => mutation.mutate(() => archiveThread({ data: thread.id }))}><Archive /></IconButton>
              <IconButton ref={deleteTrigger} label="Delete Thread" disabled={busy} onClick={() => { setActionError(''); setDeleteTarget(thread); setForm(null) }}><Trash2 /></IconButton>
            </div>}
          </div>
          {isPending && <div role="status" aria-label="Loading workspace" className="grid gap-3 p-4"><Skeleton className="h-5 w-1/2" /><Skeleton className="h-16" /></div>}
          {error && <p role="alert">{error.message}</p>}
          {actionError && !form && !deleteTarget && <p className="error" role="alert">{actionError}</p>}
          {thread ? <ThreadChat key={thread.id} threadId={thread.id} graphAvailable={true}
            onHighlight={setTraceHighlight}
            onNavigate={selection => setInspectorSelection(previous => ({ ...selection, focusToken: (previous?.focusToken ?? 0) + 1 }))} openDiff={(revision: InspectorRevision) => setInspectorSelection(previous => ({ threadId: thread.id, tab: 'diff', revision, focusToken: (previous?.focusToken ?? 0) + 1 }))} /> :
            <div className="transcript"><div className="empty"><MessageSquare size={26} /><strong>Select or create a Story</strong>
              <p>Each Thread evolves its own Story revision.</p></div></div>}
        </>} inspector={<Inspector key={thread?.id} storyId={story?.id} threadId={thread?.id} traceHighlight={traceHighlight?.threadId === thread?.id ? traceHighlight ?? undefined : undefined} selection={inspectorSelection?.threadId === thread?.id ? inspectorSelection : undefined} onFocusGraph={recordId => thread && setInspectorSelection(previous => ({ threadId: thread.id, tab: 'graph', recordId, focusToken: (previous?.focusToken ?? 0) + 1 }))} onForked={async id => { await queryClient.invalidateQueries({ queryKey: ['workspace'] }); setThreadId(id) }} />} />
    <Dialog open={!!form} onOpenChange={open => { if (!open && !busy) setForm(null) }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg" showCloseButton={!busy}>
        <DialogTitle>{form === 'story' ? 'New Story' : form === 'thread' ? 'New Thread' : 'Rename Thread'}</DialogTitle>
        {actionError && <p className="error" role="alert">{actionError}</p>}
          {form === 'story' && <NewStoryForm local={data?.authMode !== 'oauth'} hosts={data?.gitHosts ?? []}
            loadRepositories={host => getRemoteRepositories({ data: host })} busy={busy} onCancel={() => setForm(null)}
            onCreate={request => mutation.mutate(async () => {
              const result = await createStory({ data: request })
              setStoryId(result.id); setThreadId('')
            })} />}
          {form && form !== 'story' && <form className="grid gap-3" onSubmit={submit}>
            <Field><FieldLabel htmlFor="thread-title">Title</FieldLabel><Input id="thread-title" autoFocus required maxLength={200} value={name} onChange={e => setName(e.target.value)} /></Field>
            <div className="actions"><Button type="submit" disabled={busy || !name.trim()}>{busy ? 'Saving…' : form === 'rename' ? 'Save' : 'Create'}</Button>
              <Button type="button" variant="ghost" disabled={busy} onClick={() => setForm(null)}>Cancel</Button></div>
          </form>}
      </DialogContent>
    </Dialog>
    <DeleteThreadDialog title={deleteTarget?.title} busy={busy} error={actionError} trigger={deleteTrigger}
      onClose={() => setDeleteTarget(null)} onConfirm={() => { if (deleteTarget) mutation.mutate(() => deleteThread({ data: deleteTarget.id })) }} />
    <SettingsOverlay open={settingsOpen} authMode={data?.authMode} trigger={settingsTrigger} onClose={() => setSettingsOpen(false)} />
    {thread && <SettingsOverlay key={thread.id} open={threadSettingsId === thread.id} threadId={thread.id}
      trigger={threadSettingsTrigger} onClose={() => setThreadSettingsId(null)} />}
  </main>
}
