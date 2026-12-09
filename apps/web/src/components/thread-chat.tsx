import { UsageSummary } from './usage-summary'
import { PanelSkeleton } from './ui/panel-skeleton'
import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertCircle, CheckCircle2, Info, MessageSquare } from 'lucide-react'
import type { ThreadView, CreativeMode } from '../lib/turn-service'
import { getThreadView, postTurn, postResume } from '../lib/turn-client'
import { applyTraceProgress, reconcileThreadFetch, subscribeThreadEvents, threadEventRefreshesView, type ConnectionState } from '../lib/thread-events'
import { readTrace } from '../lib/turn-trace'
import { Button } from './ui/button'
import { Badge } from './ui/badge'
import { Alert, AlertTitle, AlertDescription } from './ui/alert'
import { Textarea } from './ui/textarea'
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from './ui/select'
import { AlertDialog, AlertDialogTrigger, AlertDialogContent, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, AlertDialogCancel, AlertDialogAction } from './ui/alert-dialog'
import { AuthorPromptCard, type ResumeResponse, type StagedDiff } from './author-prompt-card'
import { SafeMarkdown } from './safe-markdown'
import { ThreadTrace, type TraceNavigation, type TracePin } from './thread-trace'

const nodeLabel = (node: string) => node.replaceAll('_', ' ')

/** Treat retained pre-upgrade notices the same as new structured errors. */
function TurnNotice({ body, payloadJson }: { body: string; payloadJson: string | null }) {
  let severity: unknown
  try { severity = JSON.parse(payloadJson ?? '{}')?.severity } catch { /* Legacy notice */ }
  const isError = severity === 'error' || (severity !== 'info' && /^Command failed:/i.test(body))
  const missingIdentity = isError && /Author identity unknown|Committer identity unknown|unable to auto-detect email address|empty ident name/i.test(body)
  const commandFailed = /^Command failed:/i.test(body)
  const firstLine = body.split(/\r?\n/, 1)[0]!.trim()
  const long = body.length > 240 || /\r?\n/.test(body)
  const showDetails = commandFailed || long || missingIdentity
  const title = missingIdentity ? 'Git commit could not be created' : isError ? 'Turn error' : 'System notice'
  const summary = missingIdentity ? 'Git author identity was missing. Update Studio’s Git identity configuration and resume the Turn if available.'
    : commandFailed ? 'A required command failed. See the technical details for diagnostics.'
    : long ? (firstLine && firstLine.length <= 160 ? firstLine : 'Additional information is available in the details below.') : body
  return <Alert variant={isError ? 'destructive' : 'default'} data-turn-notice={isError ? 'error' : 'info'} className="min-w-0 gap-y-1">
    {isError ? <AlertCircle /> : <Info />}
    <AlertTitle>{title}</AlertTitle>
    <AlertDescription className="min-w-0 break-words">{summary}</AlertDescription>
    {showDetails && <details className="col-start-2 min-w-0 text-xs text-muted-foreground">
      <summary className="cursor-pointer py-1 font-medium">Technical details</summary>
      <pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/60 p-2 font-mono text-xs text-foreground">{body}</pre>
    </details>}
  </Alert>
}

function completedSummary(message: ThreadView['messages'][number]) {
  if (message.kind !== 'turn_summary') return false
  try {
    const status = JSON.parse(message.payloadJson ?? '{}')?.status
    if (typeof status === 'string') return status === 'completed'
  } catch { /* Historical summary without structured payload. */ }
  return /^Turn completed(?: · [a-f0-9]+)?$/.test(message.body)
}

function committedWorkUnits(message: ThreadView['messages'][number]) {
  try {
    const count = JSON.parse(message.payloadJson ?? '{}')?.committedUnits
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) return count
  } catch { /* Legacy summary */ }
}

function CompletionSummary({ message }: { message: ThreadView['messages'][number] }) {
  const committedUnits = committedWorkUnits(message)
  return <div className="mt-2 text-sm leading-relaxed">
    <p>{committedUnits === 0 ? 'Turn complete; no Story changes committed.' : 'Requested work finished.'}</p>
    <p className="text-xs text-muted-foreground">{committedUnits !== undefined && committedUnits > 0
      ? `${committedUnits} Work unit${committedUnits === 1 ? '' : 's'} committed. ` : ''}{committedUnits !== 0 && message.commitSha ? 'Checkpoint saved to this Thread.' : 'Turn complete.'}</p>
  </div>
}

function MessageSummary({ message }: { message: ThreadView['messages'][number] }) {
  if (!message.payloadJson) return null
  try {
    const { usage, status, rescueRef, awaitingSettlement } = JSON.parse(message.payloadJson)
    if (message.kind === 'steering') return <small className="text-muted-foreground text-[12px]" role="status">{status === 'delivered' ? (awaitingSettlement ? 'Delivered · awaiting checkpoint settlement' : 'Delivered') : 'Pending'}</small>
    if (message.kind !== 'turn_summary') return null
    return <>
      {usage && typeof usage.calls === 'number' && typeof usage.tokens === 'number' && typeof usage.costUsd === 'number' && !readTrace(message.payloadJson) && <small className="text-muted-foreground text-[12px]"><UsageSummary usage={usage} /></small>}
      {status === 'cancelled' && <div className="text-muted-foreground text-[12px]">Thread retained at <code>{message.commitSha}</code>
        {typeof rescueRef === 'string' && <p>Rescue ref: <code>{rescueRef}</code></p>}</div>}
    </>
  } catch { return null }
}

export function ThreadChatView({ view, mode, setMode, prompt, setPrompt, submit, pending, error, connection, control, respond, openDiff, settingsTrigger, readOnly = false, ...navigation }:
  TraceNavigation & { view?: ThreadView; mode: CreativeMode; setMode: (mode: CreativeMode) => void
    prompt: string; setPrompt: (prompt: string) => void; submit: () => void; pending: boolean; error?: string
    connection: string; settingsTrigger?: ReactNode; readOnly?: boolean; respond?: (checkpointId: string, response: ResumeResponse) => void; openDiff?: (diff: StagedDiff | string) => void; control: (action: 'pause' | 'cancel' | 'resume') => void }) {
  const inspection = view?.inspection
  const approval = inspection?.checkpointId && inspection.pendingAuthorPrompt && 'draftSha' in inspection.pendingAuthorPrompt
    ? { checkpointId: inspection.checkpointId, commitSha: inspection.commitSha, draftSha: inspection.pendingAuthorPrompt.draftSha } : undefined
  const [pin, setPin] = useState<TracePin>()
  const [confirmCancel, setConfirmCancel] = useState(false)
  const active = view?.busy || inspection?.status === 'active'
  const resumable = inspection?.status === 'paused' || inspection?.status === 'interrupted'
  const canContinue = resumable && !inspection?.pendingAuthorPrompt
  const canCompose = !readOnly && Boolean(view) && (!resumable || active)
  const historicalTraces = new Map(view?.messages.flatMap(message => {
    const trace = message.kind === 'turn_summary' ? readTrace(message.payloadJson) : undefined
    return trace ? [[message.id, trace] as const] : []
  }))
  const settledIds = new Set([...historicalTraces.values()].map(trace => trace.id))
  const trace = view?.activeTrace && !settledIds.has(view.activeTrace.id) ? view.activeTrace : undefined
  const pinnedStepExists = !pin || [trace, ...historicalTraces.values()].some(t =>
    t?.id === pin.traceId && t.steps.some(step => step.seq === pin.seq))
  useEffect(() => {
    if (!pinnedStepExists) { setPin(undefined); navigation.onHighlight?.(null) }
  }, [pinnedStepExists, navigation.onHighlight])
  useEffect(() => { if (!active && !resumable) setConfirmCancel(false) }, [active, resumable])
  function send() { if (prompt.trim() && canCompose && !pending) submit() }
  function onSubmit(event: FormEvent) { event.preventDefault(); send() }
  const controls = !readOnly && (active || resumable) && <div className="flex flex-wrap items-center gap-1.5">
    {active && inspection?.pauseRequested && <span className="text-xs text-muted-foreground">Pause requested · waiting for the active node to finish</span>}
    {inspection?.draftSha && openDiff && <Button type="button" variant="ghost" size="sm" onClick={() => {
      if (inspection.checkpointId && inspection.pendingAuthorPrompt && 'draftSha' in inspection.pendingAuthorPrompt)
        openDiff({ checkpointId: inspection.checkpointId, commitSha: inspection.commitSha, draftSha: inspection.pendingAuthorPrompt.draftSha })
      else openDiff(inspection.draftSha!)
    }}>Review staged draft</Button>}
    {active && <Button type="button" size="sm" variant="secondary" disabled={pending || inspection?.pauseRequested} onClick={() => control('pause')}>{inspection?.pauseRequested ? 'Pausing…' : 'Pause'}</Button>}
    {canContinue && !active && <Button type="button" size="sm" disabled={pending} onClick={() => control('resume')}>Resume</Button>}
    <AlertDialog open={confirmCancel} onOpenChange={setConfirmCancel}>
      <AlertDialogTrigger render={<Button type="button" size="sm" variant="ghost" disabled={pending} />}>Cancel Turn</AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogTitle>Confirm cancellation</AlertDialogTitle>
        <AlertDialogDescription>Stop this Turn? Committed progress stays on the Thread; uncommitted changes are rescued when present.</AlertDialogDescription>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep working</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={pending} onClick={() => { setConfirmCancel(false); control('cancel') }}>Confirm Cancel</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </div>
  return <>
    <div className="transcript flex-1 min-h-0 flex flex-col gap-3.5 p-4 overflow-auto text-[14px] leading-[1.65] [&>*]:shrink-0 [&_article]:wrap-anywhere" aria-live="polite">
      <div className="mx-auto flex w-full max-w-3xl min-w-0 grow flex-col gap-3">
        {view?.messages.map(message => {
          const historical = historicalTraces.get(message.id)
          const completed = historical ? historical.status === 'completed' : completedSummary(message)
          const actions = <>
            {completed && <CompletionSummary message={message} />}
            <MessageSummary message={message} />
            {message.commitSha && (!completed || committedWorkUnits(message) !== 0) && openDiff && <Button variant="ghost" size="sm" onClick={() => openDiff(message.commitSha!)}>Review commit</Button>}
          </>
          if (historical) return <ThreadTrace key={message.id} trace={historical} committedUnits={committedWorkUnits(message)}
            diffAction={message.commitSha && (!completed || committedWorkUnits(message) !== 0) && openDiff ? () => openDiff(message.commitSha!) : undefined}
            approval={approval} pin={pin} onPinChange={setPin} {...navigation}>
            {completed && <p className="text-xs text-muted-foreground">{committedWorkUnits(message) === 0 ? 'Turn complete; no Story changes committed.' : 'Requested work finished. ' + (message.commitSha ? 'Checkpoint saved to this Thread.' : 'Turn complete.')}</p>}
            <MessageSummary message={message} />
          </ThreadTrace>
          if (completed) return <article key={message.id} className="min-w-0 rounded-lg bg-verified-bg/35 p-3">
            <div className="flex items-center gap-2 font-medium text-verified"><CheckCircle2 className="size-4 shrink-0" aria-hidden="true" />Turn completed</div>
            {actions}
          </article>
          const author = ['author_prompt', 'author_response', 'steering'].includes(message.kind)
          return <article key={message.id} className={author ? 'chat-author-message self-end w-fit max-w-[92%] min-w-0 rounded-xl bg-muted/70 px-3 py-2' : 'min-w-0'}>
            {message.kind === 'system_notice' ? <TurnNotice body={message.body} payloadJson={message.payloadJson} /> : <>
              <small className="text-xs font-medium text-muted-foreground capitalize">{message.kind === 'assistant_message' ? 'Studio' : nodeLabel(message.kind)}</small>
              <SafeMarkdown>{message.body}</SafeMarkdown>
            </>}
            {actions}
          </article>
        })}
        {view && !view.messages.length && !trace && <div className="grid justify-items-center content-center gap-2 m-auto text-center text-muted-foreground p-5 [&_strong]:text-foreground"><MessageSquare size={26} /><strong>Your conversation starts here</strong>
          <p>Ask about your Story, discuss ideas, or describe a change to make.</p></div>}
        {trace && <ThreadTrace key={trace.id} trace={trace} active approval={approval} pin={pin} onPinChange={setPin} {...navigation} />}
        {!trace && active && <div className="rounded-lg bg-muted/40 p-3"><strong>Turn running</strong></div>}
        {inspection?.pendingAuthorPrompt && !active && resumable && respond && !readOnly && <AuthorPromptCard
          key={inspection.checkpointId} inspection={inspection} disabled={pending} openDiff={openDiff}
          submit={response => respond(inspection.checkpointId!, response)} />}
        {!view && <PanelSkeleton label="Loading Thread…" />}
      </div>
    </div>
    {error && <div className="mx-auto w-full max-w-3xl shrink-0 px-4"><TurnNotice body={error} payloadJson='{"severity":"error"}' /></div>}
    {!readOnly && <form className="composer shrink-0 px-4 pt-2 pb-3" aria-label="Thread composer" onSubmit={onSubmit}>
      <div className="composer-surface mx-auto grid w-full max-w-3xl min-w-0 gap-1 rounded-2xl border border-input bg-card p-2 focus-within:border-ring">
        <Textarea aria-label={active ? 'Steering' : 'Author prompt'} value={prompt} onChange={e => setPrompt(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) { e.preventDefault(); send() } }}
          placeholder={active ? 'Steer remaining work…' : 'Ask a question or describe a change…'} disabled={!canCompose || pending} maxLength={100_000}
          className="min-h-16 max-h-48 resize-none border-0 bg-transparent shadow-none focus-visible:ring-0 dark:bg-transparent" />
        <div className="flex flex-wrap items-center gap-2">
          <Select items={[{ value: 'collaborative', label: 'Collaborative' }, { value: 'autonomous', label: 'Autonomous' }]} value={mode}
            disabled={active || pending || resumable} onValueChange={value => { if (value === 'collaborative' || value === 'autonomous') setMode(value) }}>
            <SelectTrigger aria-label="Creative mode"><SelectValue /></SelectTrigger>
            <SelectContent><SelectItem value="collaborative">Collaborative</SelectItem><SelectItem value="autonomous">Autonomous</SelectItem></SelectContent>
          </Select>
          {settingsTrigger}
          {connection !== 'Live' && <Badge variant="outline" role="status">{connection}</Badge>}
          <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-1.5">
            {controls}
            <Button type="submit" disabled={!canCompose || pending || !prompt.trim()}>{active ? 'Send Steering' : 'Send'}</Button>
          </div>
        </div>
        <span className="px-1 text-right text-[11px] text-muted-foreground">Ctrl/⌘ + Enter to send</span>
      </div>
    </form>}
  </>
}

export function ThreadChat({ threadId, openDiff, onHighlight, onNavigate, graphAvailable, settingsTrigger, readOnly = false }: TraceNavigation & { threadId: string; settingsTrigger?: ReactNode; readOnly?: boolean; openDiff?: (diff: StagedDiff | string) => void }) {
  const client = useQueryClient()
  const queryKey = ['thread', threadId]
  const [connection, setConnection] = useState<ConnectionState>('connecting')
  const query = useQuery({ queryKey, queryFn: async ({ signal }) => reconcileThreadFetch(threadId, await getThreadView(threadId, false, signal)),
    enabled: connection !== 'unauthorized', retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false })
  const [selectedMode, setMode] = useState<CreativeMode>()
  // A dedicated Settings route unmounts the workspace. Retain unsent
  // composer text in the session's in-memory query cache, never on disk.
  const draftKey = ['thread-draft', threadId]
  const [prompt, updatePrompt] = useState(() => client.getQueryData<string>(draftKey) ?? '')
  function setPrompt(value: string) {
    updatePrompt(value)
    client.setQueryData(draftKey, value)
  }
  useEffect(() => {
    return subscribeThreadEvents(threadId, {
      onSnapshot: (view, needsRefresh) => {
        void client.cancelQueries({ queryKey: ['thread', threadId] })
        client.setQueryData(['thread', threadId], view)
        if (needsRefresh) void client.invalidateQueries({ queryKey: ['thread', threadId] })
      },
      onProgress: event => {
        client.setQueryData<ThreadView>(['thread', threadId], previous => previous ? applyTraceProgress(previous, event) : previous)
        if (threadEventRefreshesView(event)) void client.invalidateQueries({ queryKey: ['thread', threadId] })
      },
      onConnection: setConnection,
    })
  }, [client, threadId])
  const connectionLabel = { connecting: 'Connecting…', live: 'Live', reconnecting: 'Reconnecting…', unauthorized: 'Sign in again' }[connection]
  const mode = selectedMode ?? query.data?.defaultMode ?? 'collaborative'
  const active = Boolean(query.data?.busy || query.data?.inspection?.status === 'active')
  const mutation = useMutation({
    mutationFn: async (action: 'send' | 'pause' | 'cancel' | 'resume' | { checkpointId: string; response: ResumeResponse }) => {
      if (typeof action === 'object') { await postResume(threadId, action); return }
      if (action === 'send') {
        if (active) await postTurn(threadId, { action: 'steer', message: prompt })
        else await postTurn(threadId, { objective: prompt, mode })
        setPrompt('')
      } else if (action === 'resume') {
        const checkpointId = query.data?.inspection?.checkpointId
        if (!checkpointId) throw new Error('Reload the Thread before resuming')
        await postResume(threadId, { checkpointId })
      } else await postTurn(threadId, { action })
    },
    onSettled: () => client.invalidateQueries({ queryKey }),
  })
  return <ThreadChatView settingsTrigger={settingsTrigger} readOnly={readOnly} view={query.data} mode={mode} setMode={setMode} prompt={prompt}
    setPrompt={setPrompt} submit={() => mutation.mutate('send')} pending={mutation.isPending}
    error={mutation.error?.message ?? query.error?.message} connection={connectionLabel} control={action => mutation.mutate(action)}
    respond={(checkpointId, response) => mutation.mutate({ checkpointId, response })} openDiff={openDiff}
    threadId={threadId} onHighlight={onHighlight} onNavigate={onNavigate} graphAvailable={graphAvailable} />
}
