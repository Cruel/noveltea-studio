import { useId, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { Link } from '@tanstack/react-router'
import { Archive, ArchiveRestore, ChevronDown, ChevronRight, Folder, FolderGit2, GitBranch, GitFork, MoreHorizontal, Pencil, Plus, Trash2 } from 'lucide-react'
import { threadSwitchSearch, type InspectorNavigation } from '../lib/inspector-navigation'
import type { getWorkspace } from '../lib/studio.functions'
import { storyActivity, type ActivityStatus } from '../lib/thread-activity'
import { useOwnerActivity } from './owner-activity'
import { ActivityIndicator, StoryActivityIndicators, activityLabels, storyActivityLabel } from './sidebar-activity'
import { GitProviderIcon } from './git-provider-icon'
import { Button } from './ui/button'
import { IconButton } from './ui/icon-button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from './ui/dropdown-menu'
import { usePreference } from './workspace-layout'

type RailNavigation = Pick<InspectorNavigation, 'search' | 'approval'>

type Catalog = Awaited<ReturnType<typeof getWorkspace>>
type Story = Catalog['stories'][number]
type Thread = Catalog['threads'][number]
type StoryStatus = NonNullable<ReturnType<ReturnType<typeof storyActivity>['get']>>
export type RailTarget = { kind: 'story' | 'thread'; id: string; storyId: string; title: string }
type RailAction = 'rename' | 'archive' | 'restore' | 'delete' | 'new-thread'
type OnAction = (action: RailAction, target: RailTarget, trigger: RefObject<HTMLButtonElement | null>) => void

const priority: Partial<Record<ActivityStatus, number>> = { interrupted: 3, paused: 2, active: 1 }
const rank = (status?: ActivityStatus) => status ? priority[status] ?? 0 : 0
const recency = (thread: Thread) => Date.parse(thread.lastAccessedAt ?? thread.updatedAt ?? thread.createdAt)
const storyTarget = (story: Story): RailTarget => ({ kind: 'story', id: story.id, storyId: story.id, title: story.title })
const threadTarget = (thread: Thread): RailTarget => ({ kind: 'thread', id: thread.id, storyId: thread.storyId, title: thread.title })

function RailSection({ title, expanded, toggle, children, action }: {
  title: string; expanded: boolean; toggle: () => void; children: ReactNode; action?: ReactNode
}) {
  const id = useId()
  return <section className="rail-section [&+section]:mt-3" aria-label={title}>
    <div className="flex items-center min-h-[26px] text-muted-foreground text-xs font-semibold">
      <button type="button" className="flex flex-1 items-center gap-1 text-left px-1 py-[3px] min-w-0 rounded-sm focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-2" aria-expanded={expanded} aria-controls={id} onClick={toggle}>
        {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}{title}
      </button>{action}
    </div>
    <div id={id} hidden={!expanded}>{expanded && children}</div>
  </section>
}

function RowMenu({ target, actions, busy, onAction, description }: {
  target: RailTarget; actions: ('rename' | 'archive' | 'restore' | 'delete')[]; busy: boolean; onAction: OnAction; description?: string
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  const label = target.kind === 'story' ? 'Story' : 'Thread'
  return <DropdownMenu>
    <DropdownMenuTrigger render={<Button ref={trigger} variant="ghost" size="icon-xs" className="rail-row-action opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 aria-expanded:opacity-100 pointer-coarse:opacity-100 [@media(hover:none)]:opacity-100" />} aria-label={label + ' actions for ' + target.title} aria-description={description} disabled={busy}>
      <MoreHorizontal />
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" className="w-auto min-w-36">
      {actions.map(action => {
        const Icon = action === 'rename' ? Pencil : action === 'archive' ? Archive : action === 'restore' ? ArchiveRestore : Trash2
        return <DropdownMenuItem key={action} variant={action === 'delete' ? 'destructive' : 'default'} onClick={() => onAction(action, target, trigger)}>
          <Icon />{action[0]!.toUpperCase() + action.slice(1)} {label}
        </DropdownMenuItem>
      })}
    </DropdownMenuContent>
  </DropdownMenu>
}

function StoryRow({ story, selected, busy, close, status, onAction, inspectorNavigation }: {
  story: Story; selected: boolean; busy: boolean; close: () => void; status?: StoryStatus; onAction: OnAction; inspectorNavigation?: RailNavigation
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  const source = story.sourceKind === 'managed' ? 'Studio-managed repository' : story.sourceKind === 'local' ? 'Connected local repository'
    : 'Connected ' + (story.sourceKind === 'github' ? 'GitHub' : 'GitLab') + ' repository'
  const actions: ('archive' | 'restore' | 'delete')[] = story.archivedAt ? ['restore', 'delete'] : ['archive', 'delete']
  return <div className="rail-row group/row flex flex-1 items-center min-w-0 rounded-[5px] pr-0.5 hover:bg-[var(--sidebar-selection)] focus-within:bg-[var(--sidebar-selection)] has-[:is([aria-current=true],[aria-current=page])]:bg-[var(--sidebar-selection)]">
    <Link to="/stories/$storyId" params={{ storyId: story.id }} search={threadSwitchSearch(inspectorNavigation?.search)} preload={false} className="rail-row-link flex flex-1 min-w-0 items-center gap-[5px] px-[5px] py-1 text-[length:var(--chrome-size)] min-h-[var(--row-height)] leading-tight rounded [&>svg]:shrink-0 [&:is([aria-current=true],[aria-current=page])]:text-primary focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-2 no-underline"
      aria-label={story.title} aria-description={[source, story.effectivelyArchived && 'Archived', status && storyActivityLabel(status)].filter(Boolean).join(' · ')}
      aria-current={selected ? 'true' : undefined} aria-disabled={busy || undefined} onClick={event => { if (busy) event.preventDefault(); else close() }}>
      <span className="shrink-0" title={source} aria-hidden="true">{story.sourceKind === 'github' || story.sourceKind === 'gitlab' ? <GitProviderIcon provider={story.sourceKind} /> : story.sourceKind === 'local' ? <FolderGit2 size={15} /> : <Folder size={15} />}</span>
      <span className="truncate flex-1" title={story.title}>{story.title}</span>
      {status && <StoryActivityIndicators activity={status} />}
    </Link>
    {!story.effectivelyArchived && <IconButton ref={trigger} label={'New Thread for ' + story.title} size="icon-xs" className="rail-row-action opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 aria-expanded:opacity-100 pointer-coarse:opacity-100 [@media(hover:none)]:opacity-100" disabled={busy} onClick={() => onAction('new-thread', storyTarget(story), trigger)}><Plus /></IconButton>}
    <RowMenu target={storyTarget(story)} actions={actions} busy={busy} onAction={onAction} />
  </div>
}

function ThreadRow({ thread, story, active, selected, status, busy, close, onAction, inspectorNavigation }: {
  thread: Thread; story: Story; active: boolean; selected: boolean; inspectorNavigation?: RailNavigation; status?: ActivityStatus; busy: boolean; close: () => void; onAction: OnAction
}) {
  const actions: ('rename' | 'archive' | 'restore' | 'delete')[] = active ? ['rename', 'archive', 'delete'] :
    thread.archivedAt ? ['restore', 'delete'] : ['archive', 'delete']
  return <div className="rail-row group/row flex flex-1 items-center min-w-0 rounded-[5px] pr-0.5 hover:bg-[var(--sidebar-selection)] focus-within:bg-[var(--sidebar-selection)] has-[:is([aria-current=true],[aria-current=page])]:bg-[var(--sidebar-selection)]">
    <Link to="/stories/$storyId/$threadId" params={{ storyId: thread.storyId, threadId: thread.id }} search={selected ? inspectorNavigation?.search ?? {} : threadSwitchSearch(inspectorNavigation?.search)} state={{ inspectorApproval: selected ? inspectorNavigation?.approval : undefined, inspectorView: undefined }} preload={false} className="rail-row-link flex flex-1 min-w-0 items-center gap-[5px] px-[5px] py-1 text-[length:var(--chrome-size)] min-h-[var(--row-height)] leading-tight rounded [&>svg]:shrink-0 [&:is([aria-current=true],[aria-current=page])]:text-primary focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-2 no-underline"
      aria-label={thread.title} aria-description={[story.title, thread.parentThreadId && 'Forked Thread', status && activityLabels[status],
        !active && (thread.archivedAt ? 'Independently archived' : 'Archived by parent')].filter(Boolean).join(' · ')}
      aria-current={selected ? 'true' : undefined} aria-disabled={busy || undefined} onClick={event => { if (busy) event.preventDefault(); else close() }}>
      <GitBranch size={14} aria-hidden="true" />
      <span className="min-w-0 flex-1"><span className="block truncate" title={thread.title}>{thread.title}</span>
        {active && <span className="text-muted-foreground text-[11px] leading-[1.35] block truncate" title={story.title}>{story.title}</span>}</span>
      {status && <ActivityIndicator status={status} />}
      {thread.parentThreadId && <span title="Forked Thread" aria-hidden="true" className="text-muted-foreground"><GitFork size={12} /></span>}
    </Link>
    <RowMenu target={threadTarget(thread)} description={story.title} actions={actions} busy={busy} onAction={onAction} />
  </div>
}

function ArchivedStory({ story, threads, storyId, threadId, busy, close, onAction, inspectorNavigation }: {
  story: Story; threads: Thread[]; inspectorNavigation?: RailNavigation; storyId?: string; threadId?: string; busy: boolean; close: () => void; onAction: OnAction
}) {
  const [expanded, setExpanded] = useState(true)
  const id = useId()
  return <div className="rail-archive-group">
    <div className="flex items-center min-w-0">
      {threads.length > 0 && <button type="button" className="py-[5px] pl-[3px] shrink-0 text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-2" aria-label={'Archived Threads for ' + story.title} aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(value => !value)}>
        {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </button>}
      {story.effectivelyArchived ? <StoryRow inspectorNavigation={inspectorNavigation} story={story} selected={story.id === storyId && !threadId} busy={busy} close={close} onAction={onAction} /> :
        <span className="rail-row-link flex flex-1 min-w-0 items-center gap-[5px] px-[5px] py-1 text-[length:var(--chrome-size)] min-h-[var(--row-height)] leading-tight rounded [&>svg]:shrink-0 [&:is([aria-current=true],[aria-current=page])]:text-primary focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-2"><span className="truncate" title={story.title}>{story.title}</span></span>}
    </div>
    {story.repositoryArchivedAt && <Link className="text-muted-foreground text-[11px] leading-[1.35] block px-2 underline" to="/repos/$repositoryId" params={{ repositoryId: story.repositoryId }} onClick={close}>Manage archived Repository</Link>}
    {threads.length > 0 && <div id={id} hidden={!expanded} className="ml-2.5 pl-1 border-l border-border">
      {expanded && threads.map(thread => <ThreadRow inspectorNavigation={inspectorNavigation} key={thread.id} thread={thread} story={story} active={false} selected={thread.id === threadId} busy={busy} close={close} onAction={onAction} />)}
    </div>}
  </div>
}

export function WorkspaceRail({ catalog, storyId, threadId, busy, close, onNewStory, onAction, inspectorNavigation }: {
  catalog?: Catalog; inspectorNavigation?: RailNavigation; storyId?: string; threadId?: string; busy: boolean; close: () => void; onNewStory: () => void; onAction: OnAction
}) {
  const activity = useOwnerActivity()
  const [activeExpanded, setActiveExpanded] = usePreference('studio.railActiveExpanded', true, raw => raw !== 'false')
  const [storiesExpanded, setStoriesExpanded] = usePreference('studio.railStoriesExpanded', true, raw => raw !== 'false')
  const [archiveExpanded, setArchiveExpanded] = usePreference('studio.railArchiveExpanded', false, raw => raw === 'true')
  const statuses = useMemo(() => storyActivity(activity.threads), [activity.threads])
  const { active, archived } = useMemo(() => {
    const stories = new Map(catalog?.stories.map(story => [story.id, story]))
    const active = (catalog?.threads ?? []).flatMap(thread => {
      const story = stories.get(thread.storyId)
      return story ? [{ thread, story, status: activity.threads.get(thread.id)?.status }] : []
    }).sort((a, b) => rank(b.status) - rank(a.status) || recency(b.thread) - recency(a.thread) || a.thread.id.localeCompare(b.thread.id))
    const groups = new Map<string, { story: Story; threads: Thread[] }>()
    for (const story of catalog?.archivedStories ?? []) groups.set(story.id, { story, threads: [] })
    for (const thread of catalog?.archivedThreads ?? []) {
      const group = groups.get(thread.storyId)
      if (group) group.threads.push(thread)
      else {
        const story = stories.get(thread.storyId)
        if (story) groups.set(story.id, { story, threads: [thread] })
      }
    }
    return { active, archived: [...groups.values()] }
  }, [catalog, activity.threads])
  return <>
    {activity.connection === 'reconnecting' && <p role="status" className="px-2 text-xs text-muted-foreground">Reconnecting activity…</p>}
    <RailSection title="Active Threads" expanded={activeExpanded} toggle={() => setActiveExpanded(value => !value)}>
      {active.map(({ thread, story, status }) => <ThreadRow inspectorNavigation={inspectorNavigation} key={thread.id} thread={thread} story={story} active selected={thread.id === threadId} status={status} busy={busy} close={close} onAction={onAction} />)}
      {catalog && !active.length && <p className="text-muted-foreground text-xs px-2 py-1">No active Threads.</p>}
    </RailSection>
    <RailSection title="Stories" expanded={storiesExpanded} toggle={() => setStoriesExpanded(value => !value)} action={<IconButton label="New Story" size="icon-xs" disabled={busy} onClick={onNewStory}><Plus /></IconButton>}>
      {catalog?.stories.map(story => <StoryRow inspectorNavigation={inspectorNavigation} key={story.id} story={story} selected={story.id === storyId} status={statuses.get(story.id)} busy={busy} close={close} onAction={onAction} />)}
      {catalog && !catalog.stories.length && <p className="text-muted-foreground text-xs px-2 py-1">Create or connect a Story to begin.</p>}
    </RailSection>
    <RailSection title="Archived" expanded={archiveExpanded} toggle={() => setArchiveExpanded(value => !value)}>
      {archived.map(group => <ArchivedStory inspectorNavigation={inspectorNavigation} key={group.story.id} {...group} storyId={storyId} threadId={threadId} busy={busy} close={close} onAction={onAction} />)}
      {catalog && !archived.length && <p className="text-muted-foreground text-xs px-2 py-1">Nothing archived.</p>}
    </RailSection>
  </>
}
