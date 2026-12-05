import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Link, useNavigate, useRouter } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Archive, ArchiveRestore, FolderGit2, Folder, GitBranch, GitFork, MessageSquare, Pencil, Plus, Settings, Trash2 } from 'lucide-react'
import { PublishSheet } from './publish-sheet'
import { getThreadView } from '../lib/turn-client'
import { ThreadChat } from './thread-chat'
import { Button } from './ui/button'
import { SettingsOverlay } from './settings-panel'
import { Inspector, type InspectorSelection } from './story-inspector'
import type { InspectorRevision, TraceHighlight } from '../lib/story-inspector'
import { changeCatalogLifecycle, createStory, createThread, getWorkspace, renameThread } from '../lib/studio.functions'

import { resolveWorkspace } from '../lib/workspace-navigation.functions'
import { NewStoryForm, sourceLabels, type StorySource } from './remote-repository-browser'
import { Input } from './ui/input'
import { Field, FieldLabel } from './ui/field'
import { WorkspaceLayout } from './workspace-layout'
import { IconButton } from './ui/icon-button'
import { Dialog, DialogContent, DialogTitle } from './ui/dialog'
import { DeleteThreadDialog } from './delete-thread-dialog'
import { Skeleton } from './ui/skeleton'
import { useOwnerActivity } from './owner-activity'
import { storyActivity } from '../lib/thread-activity'
import { ActivityIndicator, StoryActivityIndicators, activityLabels, storyActivityLabel } from './sidebar-activity'

type Selection = NonNullable<Awaited<ReturnType<typeof resolveWorkspace>>>
type Action = () => Promise<void | 'navigated'>

export function StudioWorkspace({ selection, navigation }: { selection?: Selection; navigation?: (compact: boolean) => ReactNode } = {}) {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const router = useRouter()
  const { data, error, isPending } = useQuery({ queryKey: ['workspace'], queryFn: () => getWorkspace() })
  const [inspectorSelection, setInspectorSelection] = useState<InspectorSelection>()
  const [traceHighlight, setTraceHighlight] = useState<TraceHighlight | null>(null)
  const [threadSettingsId, setThreadSettingsId] = useState<string | null>(null)
  const [form, setForm] = useState<'story' | 'thread' | 'rename' | null>(null)
  const [name, setName] = useState('')
  const [actionError, setActionError] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<{ kind: 'story' | 'thread'; id: string; title: string; storyId: string } | null>(null)
  const [showArchives, setShowArchives] = useState(false)

  // The loader's authorized exact selection is the only authority. Catalog
  // refreshes may update visible labels, but can never substitute a Thread.
  const story = selection?.story
  const selectedThread = selection?.thread
  const catalogThread = selectedThread && data?.threads.find(t => t.id === selectedThread.id && t.storyId === selectedThread.storyId)
  const thread = selectedThread && { ...selectedThread,
    title: catalogThread?.title ?? selectedThread.title, defaultMode: catalogThread?.defaultMode ?? selectedThread.defaultMode }
  const stories = [...(data?.stories ?? []), ...(showArchives ? data?.archivedStories ?? [] : [])]
  const threads = [...(data?.threads ?? []), ...(showArchives || story?.effectivelyArchived ? data?.archivedThreads ?? [] : [])].filter(t => t.storyId === story?.id)
  const activity = useOwnerActivity()
  const storyStatuses = useMemo(() => storyActivity(activity.threads), [activity.threads])
  const archived = !!thread?.effectivelyArchived || !!story?.effectivelyArchived
  const goStory = (storyId: string) => navigate({ to: '/stories/$storyId', params: { storyId } })
  const goThread = (storyId: string, threadId: string) => navigate({ to: '/stories/$storyId/$threadId', params: { storyId, threadId } })
  useEffect(() => {
    setTraceHighlight(null)
    setThreadSettingsId(null)
    setForm(null)
    setDeleteTarget(null)
    setActionError('')
    setInspectorSelection(current => current?.threadId === thread?.id ? current : undefined)
  }, [story?.id, thread?.id])
  // Observe the existing ThreadChat query without issuing another request.
  const threadView = useQuery({ queryKey: ['thread', thread?.id], enabled: false,
    queryFn: ({ signal }) => getThreadView(thread!.id, false, signal) }).data
  const publicationDisabled = !!threadView?.busy || !!threadView?.inspection &&
    !['completed', 'cancelled'].includes(threadView.inspection.status)

  const mutation = useMutation({
    mutationFn: (action: Action) => action(),
    onMutate: () => setActionError(''),
    onSuccess: async outcome => {
      // Navigation already reloads the authorized destination. Invalidating it
      // again can cancel a just-started route loader on the next navigation.
      if (outcome !== 'navigated') {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ['workspace'] }), queryClient.invalidateQueries({ queryKey: ['registered-stories'] }),
          queryClient.invalidateQueries({ queryKey: ['repository-catalog'] }),
          queryClient.invalidateQueries({ queryKey: ['repository-detail'] }),
          queryClient.invalidateQueries({ queryKey: ['dashboard'], refetchType: 'none' }),
        ])
        await router.invalidate({ sync: true })
      }
      setForm(null); setDeleteTarget(null)
    },
    onError: e => setActionError(e instanceof Error ? e.message : 'Request failed'),
  })
  const busy = mutation.isPending
  const deleteTrigger = useRef<HTMLButtonElement>(null)
  const storyDeleteTrigger = useRef<HTMLButtonElement>(null)
  const threadSettingsTrigger = useRef<HTMLButtonElement>(null)

  function openForm(next: typeof form, initial = '') {
    setName(initial); setActionError(''); setDeleteTarget(null); setForm(next)
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    mutation.mutate(async () => {
      if (form === 'thread' && story) {
        const result = await createThread({ data: { storyId: story.id, title: name } })
        await queryClient.invalidateQueries({ queryKey: ['workspace'] })
        await goThread(story.id, result.id)
        return 'navigated'
      } else if (form === 'rename' && thread) {
        await renameThread({ data: { id: thread.id, title: name } })
      }
    })
  }

  return <main className="workspace">
    <WorkspaceLayout navigation={navigation} inspectorRequest={inspectorSelection?.threadId === thread?.id ? inspectorSelection : undefined} sidebar={close => <>
          <div className="section-heading"><span>Stories</span><IconButton label={showArchives ? 'Hide archives' : 'Show archives'} aria-pressed={showArchives} onClick={() => setShowArchives(value => !value)}><Archive /></IconButton><IconButton label="New Story" disabled={busy} onClick={() => { close(); openForm('story') }}><Plus /></IconButton></div>
          {activity.connection === 'reconnecting' && <p role="status" className="px-2 text-xs text-muted-foreground">Reconnecting activity…</p>}
          {stories.map(s => {
            const status = !s.effectivelyArchived ? storyStatuses.get(s.id) : undefined
            const source = s.sourceKind === 'managed' ? 'Studio-managed repository' : s.sourceKind === 'local' ? 'Connected local repository' : 'Connected ' + sourceLabels[s.sourceKind as StorySource] + ' repository'
            return <Link to="/stories/$storyId" params={{ storyId: s.id }} preload={false} key={s.id} className="navigation no-underline" aria-description={[source, status && storyActivityLabel(status)].filter(Boolean).join(' · ')} aria-current={story?.id === s.id ? 'true' : undefined}
              aria-disabled={busy || undefined} onClick={event => { if (busy) event.preventDefault(); else close() }}>{s.sourceKind !== 'managed' ? <FolderGit2 size={16} aria-hidden="true" /> : <Folder size={16} aria-hidden="true" />}
              <span className="min-w-0 flex-1">{s.title}{s.effectivelyArchived ? ' (Archived)' : ''}</span>
              {status && <StoryActivityIndicators activity={status} />}
              <small className="nav-badge" title={source} aria-hidden="true">{s.sourceKind === 'managed' ? 'Managed' : s.sourceKind === 'local' ? 'Local' : sourceLabels[s.sourceKind as StorySource]}</small>
            </Link>
          })}
          {!stories.length && <p className="hint">Create or connect a Story to begin.</p>}
          {story && <div className="sidebar-story-actions" role="group" aria-label={'Actions for ' + story.title}>
            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={story.title}>Story actions</span>
            {story.repositoryArchivedAt && <Link to="/repos/$repositoryId" params={{ repositoryId: story.repositoryId }}>Manage archived Repository</Link>}
            <IconButton label={story.archivedAt ? 'Restore Story' : 'Archive Story'} disabled={busy} onClick={() => mutation.mutate(() => changeCatalogLifecycle({ data: { kind: 'story', id: story.id, action: story.archivedAt ? 'restore' : 'archive' } }))}>{story.archivedAt ? <ArchiveRestore /> : <Archive />}</IconButton>
            <IconButton ref={storyDeleteTrigger} label="Delete Story" disabled={busy} onClick={() => { close(); setActionError(''); setDeleteTarget({ kind: 'story', id: story.id, title: story.title, storyId: story.id }) }}><Trash2 /></IconButton>
          </div>}
          <div className="section-heading thread-heading"><span>Threads</span><IconButton label="New Thread" disabled={busy || !story || !!story.effectivelyArchived} onClick={() => { close(); openForm('thread') }}><Plus /></IconButton></div>
          {threads.map(t => {
            const status = !t.effectivelyArchived ? activity.threads.get(t.id)?.status : undefined
            const description = [t.parentThreadId ? 'Forked Thread' : undefined, status && activityLabels[status]].filter(Boolean).join(' · ')
            return <Link to="/stories/$storyId/$threadId" params={{ storyId: t.storyId, threadId: t.id }} preload={false} key={t.id} className="navigation no-underline" aria-description={description || undefined} aria-current={thread?.id === t.id ? 'true' : undefined}
              aria-disabled={busy || undefined} onClick={event => { if (busy) event.preventDefault(); else close() }}><GitBranch size={15} aria-hidden="true" /><span className="min-w-0 flex-1">{t.title}{t.effectivelyArchived ? ' (Archived)' : ''}</span>
              {status && <ActivityIndicator status={status} />}
              {t.parentThreadId && <small className="nav-badge" title="Forked Thread" aria-hidden="true"><GitFork size={12} />Fork</small>}
            </Link>
          })}
        </>} chatHeader={<>
          <div className="chat-title"><strong>{thread?.title ?? 'No Thread selected'}</strong><div className="muted">{story?.title ?? 'Story workspace'}</div></div>
            {thread && !archived && <div className="actions chat-actions">
              {(story?.sourceKind === 'github' || story?.sourceKind === 'gitlab') &&
                <PublishSheet key={thread.id} threadId={thread.id} provider={story.sourceKind} disabled={busy || publicationDisabled} />}
              <Button ref={threadSettingsTrigger} variant="ghost" size="sm" aria-label="Thread settings" onClick={() => setThreadSettingsId(v => v === thread.id ? null : thread.id)}><Settings /><span className="chat-mode-label">{thread.defaultMode === 'autonomous' ? 'Autonomous' : 'Collaborative'}</span></Button>
              <IconButton label="Rename Thread" disabled={busy} onClick={() => openForm('rename', thread.title)}><Pencil /></IconButton>
              <IconButton label="Archive Thread" disabled={busy} onClick={() => mutation.mutate(async () => { await changeCatalogLifecycle({ data: { kind: 'thread', id: thread.id, action: 'archive' } }); await queryClient.invalidateQueries({ queryKey: ['workspace'] }); await goStory(thread.storyId); return 'navigated' })}><Archive /></IconButton>
              <IconButton ref={deleteTrigger} label="Delete Thread" disabled={busy} onClick={() => { setActionError(''); setDeleteTarget({ kind: 'thread', id: thread.id, title: thread.title, storyId: thread.storyId }); setForm(null) }}><Trash2 /></IconButton>
            </div>}
        </>} chat={<>
          {archived && <div className="flex flex-wrap items-center gap-2 p-3" role="status">
            <span>{story?.effectivelyArchived ? 'This Story or its Repository is archived. Restore the parent before authoring.' : 'This Thread is archived and read-only.'}</span>
            {thread && !thread.archivedAt && <Button size="sm" variant="outline" disabled={busy} onClick={() => mutation.mutate(() => changeCatalogLifecycle({ data: { kind: 'thread', id: thread.id, action: 'archive' } }))}>Archive Thread</Button>}
            {thread?.archivedAt && <Button size="sm" disabled={busy} onClick={() => mutation.mutate(() => changeCatalogLifecycle({ data: { kind: 'thread', id: thread.id, action: 'restore' } }))}>Restore Thread</Button>}
            {thread && <Button aria-label="Delete Thread" ref={deleteTrigger} variant="outline" size="sm" disabled={busy} onClick={() => { setActionError(''); setDeleteTarget({ kind: 'thread', id: thread.id, title: thread.title, storyId: thread.storyId }) }}>Delete Thread</Button>}
          </div>}
          {isPending && <div role="status" aria-label="Loading workspace" className="grid gap-3 p-4"><Skeleton className="h-5 w-1/2" /><Skeleton className="h-16" /></div>}
          {error && <p role="alert">{error.message}</p>}
          {actionError && !form && !deleteTarget && <p className="error" role="alert">{actionError}</p>}
          {thread ? <ThreadChat key={thread.id} threadId={thread.id} graphAvailable={true} readOnly={archived}
            onHighlight={setTraceHighlight}
            onNavigate={selection => setInspectorSelection(previous => ({ ...selection, focusToken: (previous?.focusToken ?? 0) + 1 }))} openDiff={(revision: InspectorRevision) => setInspectorSelection(previous => ({ threadId: thread.id, tab: 'diff', revision, focusToken: (previous?.focusToken ?? 0) + 1 }))} /> :
            <div className="transcript"><div className="empty"><MessageSquare size={26} /><strong>{story ? 'No active Thread' : 'Select or create a Story'}</strong>
              <p>Each Thread evolves its own Story revision.</p>{story && !archived && <Button disabled={busy} onClick={() => openForm('thread')}>Create a Thread</Button>}</div></div>}
        </>} inspector={<Inspector key={thread?.id} storyId={story?.id} threadId={thread?.id} readOnly={archived} traceHighlight={traceHighlight?.threadId === thread?.id ? traceHighlight ?? undefined : undefined} selection={inspectorSelection?.threadId === thread?.id ? inspectorSelection : undefined} onFocusGraph={recordId => thread && setInspectorSelection(previous => ({ threadId: thread.id, tab: 'graph', recordId, focusToken: (previous?.focusToken ?? 0) + 1 }))} onForked={async id => { await queryClient.invalidateQueries({ queryKey: ['workspace'] }); if (story) await goThread(story.id, id) }} />} />
    <Dialog open={!!form} onOpenChange={open => { if (!open && !busy) setForm(null) }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg" showCloseButton={!busy}>
        <DialogTitle>{form === 'story' ? 'New Story' : form === 'thread' ? 'New Thread' : 'Rename Thread'}</DialogTitle>
        {actionError && <p className="error" role="alert">{actionError}</p>}
          {form === 'story' && <NewStoryForm repositories={data?.repositories ?? []} busy={busy} onCancel={() => setForm(null)}
            onCreate={request => mutation.mutate(async () => {
              const result = await createStory({ data: request })
              if (!result.ok) throw new Error(result.error)
              await Promise.all([
                queryClient.invalidateQueries({ queryKey: ['workspace'] }), queryClient.invalidateQueries({ queryKey: ['registered-stories'] }),
                queryClient.invalidateQueries({ queryKey: ['repository-catalog'] }),
                queryClient.invalidateQueries({ queryKey: ['repository-detail'] }),
                queryClient.invalidateQueries({ queryKey: ['dashboard'], refetchType: 'none' }),
              ])
              await goStory(result.id)
              return 'navigated'
            })} />}
          {form && form !== 'story' && <form className="grid gap-3" onSubmit={submit}>
            <Field><FieldLabel htmlFor="thread-title">Title</FieldLabel><Input id="thread-title" autoFocus required maxLength={200} value={name} onChange={e => setName(e.target.value)} /></Field>
            <div className="actions"><Button type="submit" disabled={busy || !name.trim()}>{busy ? 'Saving…' : form === 'rename' ? 'Save' : 'Create'}</Button>
              <Button type="button" variant="ghost" disabled={busy} onClick={() => setForm(null)}>Cancel</Button></div>
          </form>}
      </DialogContent>
    </Dialog>
    <DeleteThreadDialog kind={deleteTarget?.kind} title={deleteTarget?.title} busy={busy} error={actionError} trigger={deleteTarget?.kind === 'story' ? storyDeleteTrigger : deleteTrigger}
      onClose={() => setDeleteTarget(null)} onConfirm={() => { if (deleteTarget) mutation.mutate(async () => { await changeCatalogLifecycle({ data: { kind: deleteTarget.kind, id: deleteTarget.id, action: 'delete', confirmed: true } }); await Promise.all([queryClient.invalidateQueries({ queryKey: ['workspace'] }), queryClient.invalidateQueries({ queryKey: ['registered-stories'] }), queryClient.invalidateQueries({ queryKey: ['repository-catalog'] }), queryClient.invalidateQueries({ queryKey: ['repository-detail'] }), queryClient.invalidateQueries({ queryKey: ['dashboard'], refetchType: 'none' })]); if (deleteTarget.kind === 'story') await navigate({ to: '/' }); else await goStory(deleteTarget.storyId); return 'navigated' }) }} />
    {thread && !archived && <SettingsOverlay key={thread.id} open={threadSettingsId === thread.id} threadId={thread.id}
      trigger={threadSettingsTrigger} onClose={() => setThreadSettingsId(null)} />}
  </main>
}
