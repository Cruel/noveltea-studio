import { useEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react'
import { useNavigate, useRouter } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { MessageSquare, Settings } from 'lucide-react'
import { PublishSheet } from './publish-sheet'
import { getThreadView } from '../lib/turn-client'
import { ThreadChat } from './thread-chat'
import { Button } from './ui/button'
import { SettingsOverlay } from './settings-panel'
import { Inspector, type InspectorSelection } from './story-inspector'
import { selectionSearch, selectionApproval, threadSwitchSearch, type InspectorNavigation, type StorySearch } from '../lib/inspector-navigation'
import type { InspectorRevision, TraceHighlight } from '../lib/story-inspector'
import { changeCatalogLifecycle, createStory, createThread, getWorkspace, renameThread } from '../lib/studio.functions'

import { resolveWorkspace } from '../lib/workspace-navigation.functions'
import { NewStoryForm } from './remote-repository-browser'
import { Input } from './ui/input'
import { Field, FieldLabel } from './ui/field'
import { WorkspaceLayout, type InspectorLocation } from './workspace-layout'
import { Dialog, DialogContent, DialogTitle } from './ui/dialog'
import { DeleteThreadDialog } from './delete-thread-dialog'
import { Skeleton } from './ui/skeleton'
import { WorkspaceRail, type RailTarget } from './workspace-rail'

type Selection = NonNullable<Awaited<ReturnType<typeof resolveWorkspace>>>
type Action = () => Promise<void | 'navigated'>

export function StudioWorkspace({ selection, navigation, inspectorNavigation, storySearch, inspectorLocation }: { selection?: Selection; navigation?: (compact: boolean) => ReactNode; inspectorNavigation?: InspectorNavigation; storySearch?: StorySearch; inspectorLocation?: InspectorLocation } = {}) {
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
  const [deleteTarget, setDeleteTarget] = useState<RailTarget | null>(null)
  const [formTarget, setFormTarget] = useState<RailTarget | null>(null)
  const [actionTrigger, setActionTrigger] = useState<RefObject<HTMLButtonElement | null>>()

  // The loader's authorized exact selection is the only authority. Catalog
  // refreshes may update visible labels, but can never substitute a Thread.
  const story = selection?.story
  const selectedThread = selection?.thread
  const catalogThread = selectedThread && data?.threads.find(t => t.id === selectedThread.id && t.storyId === selectedThread.storyId)
  const thread = selectedThread && { ...selectedThread,
    title: catalogThread?.title ?? selectedThread.title, defaultMode: catalogThread?.defaultMode ?? selectedThread.defaultMode }
  const archived = !!thread?.effectivelyArchived || !!story?.effectivelyArchived
  const threadSearch = threadSwitchSearch(inspectorNavigation?.search ?? storySearch)
  const goStory = (storyId: string) => navigate({ to: '/stories/$storyId', params: { storyId }, search: {}, state: { inspectorApproval: undefined, inspectorView: undefined } })
  const goThread = (storyId: string, threadId: string) => navigate({ to: '/stories/$storyId/$threadId', params: { storyId, threadId }, search: threadSearch, state: { inspectorApproval: undefined, inspectorView: undefined } })
  const openInspector = (intent: InspectorSelection) => {
    if (intent.threadId !== thread?.id) return
    const approval = selectionApproval(intent)
    if (approval) void queryClient.invalidateQueries({ queryKey: ['story-diff', intent.threadId, approval.draftSha, approval.checkpointId, approval.commitSha] })
    inspectorNavigation?.push(selectionSearch(intent), approval)
    setInspectorSelection(previous => ({ ...intent, focusToken: (previous?.focusToken ?? 0) + 1 }))
  }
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
        await refreshCatalogs()
        await router.invalidate({ sync: true })
      }
      setForm(null); setDeleteTarget(null)
    },
    onError: e => setActionError(e instanceof Error ? e.message : 'Request failed'),
  })
  const busy = mutation.isPending
  const threadSettingsTrigger = useRef<HTMLButtonElement>(null)

  function openForm(next: typeof form, target: RailTarget | null = null, trigger?: RefObject<HTMLButtonElement | null>) {
    setName(next === 'rename' ? target?.title ?? '' : ''); setActionError(''); setDeleteTarget(null); setFormTarget(target); setActionTrigger(trigger); setForm(next)
  }

  async function refreshCatalogs() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['workspace'] }), queryClient.invalidateQueries({ queryKey: ['registered-stories'] }),
      queryClient.invalidateQueries({ queryKey: ['repository-catalog'] }), queryClient.invalidateQueries({ queryKey: ['repository-detail'] }),
      queryClient.invalidateQueries({ queryKey: ['dashboard'], refetchType: 'none' }),
    ])
  }

  async function lifecycle(target: RailTarget, action: 'archive' | 'restore' | 'delete'): Promise<void | 'navigated'> {
    await changeCatalogLifecycle({ data: action === 'delete'
      ? { kind: target.kind, id: target.id, action, confirmed: true }
      : { kind: target.kind, id: target.id, action } })
    const selected = target.kind === 'story' ? story?.id === target.id : thread?.id === target.id
    if (selected && (action === 'delete' || action === 'archive')) {
      await refreshCatalogs()
      if (target.kind === 'story' && action === 'delete') await navigate({ to: '/' })
      else await goStory(target.storyId)
      return 'navigated'
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    mutation.mutate(async () => {
      if (form === 'thread' && formTarget) {
        const result = await createThread({ data: { storyId: formTarget.storyId, title: name } })
        await queryClient.invalidateQueries({ queryKey: ['workspace'] })
        await goThread(formTarget.storyId, result.id)
        return 'navigated'
      } else if (form === 'rename' && formTarget) {
        await renameThread({ data: { id: formTarget.id, title: name } })
      }
    })
  }

  return <main className="workspace flex flex-1 min-h-0 overflow-hidden flex-col">
    <WorkspaceLayout navigation={navigation} inspectorLocation={inspectorLocation} inspectorRequest={inspectorSelection?.threadId === thread?.id ? inspectorSelection : undefined} sidebar={close => <WorkspaceRail catalog={data} storyId={story?.id} threadId={thread?.id} inspectorNavigation={inspectorNavigation ?? (storySearch ? { search: storySearch } : undefined)} busy={busy} close={close}
          onNewStory={() => { close(); openForm('story') }}
          onAction={(action, target, trigger) => {
            if (action === 'new-thread' || action === 'rename') { close(); openForm(action === 'rename' ? 'rename' : 'thread', target, trigger) }
            else if (action === 'delete') { close(); setActionError(''); setForm(null); setActionTrigger(trigger); setDeleteTarget(target) }
            else { close(); mutation.mutate(() => lifecycle(target, action)) }
          }} />} chatHeader={<>
          <div className="chat-title min-w-0 flex-1 leading-tight [&>*]:block [&>*]:truncate"><strong>{thread?.title ?? 'No Thread selected'}</strong><div className="text-muted-foreground text-[11px]">{story?.title ?? 'Story workspace'}</div></div>
            {thread && !archived && (story?.sourceKind === 'github' || story?.sourceKind === 'gitlab') && <div className="chat-actions flex items-center flex-nowrap gap-0.5 max-w-full overflow-x-auto p-0.5">
              <PublishSheet key={thread.id} threadId={thread.id} provider={story.sourceKind} disabled={busy || publicationDisabled} />
            </div>}
        </>} chat={<>
          {archived && <div className="flex flex-wrap items-center gap-2 p-3" role="status">
            <span>{story?.effectivelyArchived ? 'This Story or its Repository is archived. Restore the parent from Archived in the sidebar before authoring.' : 'This Thread is archived and read-only. Restore it from Archived in the sidebar.'}</span>
          </div>}
          {isPending && <div role="status" aria-label="Loading workspace" className="grid gap-3 p-4"><Skeleton className="h-5 w-1/2" /><Skeleton className="h-16" /></div>}
          {error && <p role="alert">{error.message}</p>}
          {actionError && !form && !deleteTarget && <p className="text-destructive p-3 wrap-anywhere" role="alert">{actionError}</p>}
          {thread ? <ThreadChat key={thread.id} threadId={thread.id} graphAvailable={true} readOnly={archived}
            settingsTrigger={<Button type="button" ref={threadSettingsTrigger} variant="ghost" size="icon-sm" aria-label="Thread settings" title="Thread settings"
              onClick={() => setThreadSettingsId(v => v === thread.id ? null : thread.id)}><Settings /></Button>}
            onHighlight={setTraceHighlight}
            onNavigate={openInspector} openDiff={(revision: InspectorRevision) => openInspector({ threadId: thread.id, tab: 'diff', revision })} /> :
            <div className="transcript flex-1 min-h-0 flex flex-col gap-3.5 p-4 overflow-auto text-[14px] leading-[1.65] [&>*]:shrink-0 [&_article]:wrap-anywhere"><div className="grid justify-items-center content-center gap-2 m-auto text-center text-muted-foreground p-5 [&_strong]:text-foreground"><MessageSquare size={26} /><strong>{story ? 'No active Thread' : 'Select or create a Story'}</strong>
              <p>Each Thread evolves its own Story revision.</p>{story && !archived && <Button disabled={busy} onClick={() => openForm('thread', { kind: 'story', id: story.id, storyId: story.id, title: story.title })}>Create a Thread</Button>}</div></div>}
        </>} inspector={controls => <Inspector controls={controls} key={thread?.id} storyId={story?.id} threadId={thread?.id} readOnly={archived} traceHighlight={traceHighlight?.threadId === thread?.id ? traceHighlight ?? undefined : undefined} navigation={inspectorNavigation} onForked={async id => { await queryClient.invalidateQueries({ queryKey: ['workspace'] }); if (story) await goThread(story.id, id) }} />} />
    <Dialog open={!!form} onOpenChange={open => { if (!open && !busy) setForm(null) }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg" showCloseButton={!busy} finalFocus={actionTrigger}>
        <DialogTitle>{form === 'story' ? 'New Story' : form === 'thread' ? 'New Thread' : 'Rename Thread'}</DialogTitle>
        {actionError && <p className="text-destructive p-3 wrap-anywhere" role="alert">{actionError}</p>}
          {form === 'story' && <NewStoryForm repositories={data?.repositories ?? []} busy={busy} onCancel={() => setForm(null)}
            onCreate={request => mutation.mutate(async () => {
              const result = await createStory({ data: request })
              if (!result.ok) throw new Error(result.error)
              await refreshCatalogs()
              await goStory(result.id)
              return 'navigated'
            })} />}
          {form && form !== 'story' && <form className="grid gap-3" onSubmit={submit}>
            <Field><FieldLabel htmlFor="thread-title">Title</FieldLabel><Input id="thread-title" autoFocus required maxLength={200} value={name} onChange={e => setName(e.target.value)} /></Field>
            <div className="flex items-center gap-1 flex-wrap"><Button type="submit" disabled={busy || !name.trim()}>{busy ? 'Saving…' : form === 'rename' ? 'Save' : 'Create'}</Button>
              <Button type="button" variant="ghost" disabled={busy} onClick={() => setForm(null)}>Cancel</Button></div>
          </form>}
      </DialogContent>
    </Dialog>
    <DeleteThreadDialog kind={deleteTarget?.kind} title={deleteTarget?.title} busy={busy} error={actionError} trigger={actionTrigger}
      onClose={() => setDeleteTarget(null)} onConfirm={() => { if (deleteTarget) mutation.mutate(() => lifecycle(deleteTarget, 'delete')) }} />
    {thread && !archived && <SettingsOverlay key={thread.id} open={threadSettingsId === thread.id} threadId={thread.id}
      trigger={threadSettingsTrigger} onClose={() => setThreadSettingsId(null)} />}
  </main>
}
