import { PanelSkeleton } from './ui/panel-skeleton'
import { useEffect, useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { MessageSquare } from 'lucide-react'
import type { ServiceEvent, ThreadView, CreativeMode } from '../lib/turn-service'
import { getThreadView, postTurn, postResume } from '../lib/turn-client'
import { subscribeThreadEvents, threadEventRefreshesView, type ConnectionState } from '../lib/thread-events'
import { Button } from './ui/button'
import { AuthorPromptCard, type ResumeResponse, type StagedDiff } from './author-prompt-card'

type Inspection = NonNullable<ThreadView['inspection']>
type Review = Inspection['reviewerFeedback'][number]
type Validation = NonNullable<Inspection['validationFeedback']>
type Activity = { nodes: string[]; unit?: string; reviewRound?: number; usage?: Inspection['usage'];
  validation?: { feedback: Validation; needsRepair: boolean }; reviews?: readonly Review[];
  lenses?: NonNullable<Inspection['reviewLensFeedback']> }
const validationNeedsRepair = (feedback: Validation) => feedback.diagnostics.length > 0 ||
  feedback.protectionUnverified || feedback.milestoneReadiness?.minimum === 'needs-work'
const nodeLabel = (node: string) => node.replaceAll('_', ' ').replace(':', ' · ')
const nodeKey = (event: { node: string; lens?: string }) => event.lens ? event.node + ':' + event.lens : event.node

export function activityFromSnapshot(view: ThreadView): Activity {
  const inspection = view.inspection
  return { nodes: inspection?.status === 'active' ? [...inspection.activeNodes] : [],
    unit: inspection?.activeUnits[0]?.title ?? inspection?.activeUnits[0]?.objective,
    reviewRound: inspection?.reviewRound, usage: inspection?.usage,
    validation: inspection?.validationFeedback ? { feedback: inspection.validationFeedback, needsRepair: validationNeedsRepair(inspection.validationFeedback) } : undefined,
    reviews: inspection?.reviewerFeedback, lenses: inspection?.reviewLensFeedback }
}

export function applyActivityEvent(previous: Activity, event: ServiceEvent): Activity {
  switch (event.type) {
    case 'turn_started': return event.kind === 'start'
      ? { nodes: [], usage: { calls: 0, tokens: 0, costUsd: 0, elapsedMs: 0 } }
      : { ...previous, nodes: [], usage: undefined }
    case 'node_started': return { ...previous, nodes: [...new Set([...previous.nodes, nodeKey(event)])] }
    case 'node_completed': return { ...previous, nodes: previous.nodes.filter(node => node !== nodeKey(event)) }
    case 'unit_dispatched': return { nodes: previous.nodes, usage: previous.usage, unit: event.unit.title ?? event.unit.objective, reviewRound: 0 }
    case 'validation_completed': return { ...previous, validation: { feedback: event.feedback, needsRepair: event.needsRepair } }
    case 'review_lens_completed': return { ...previous, lenses: { ...previous.lenses, [event.lens]: event.feedback } }
    case 'review_completed': return { ...previous, reviewRound: event.reviewRound, reviews: event.feedback, lenses: {} }
    case 'usage_updated': {
      const old = previous.usage
      // The snapshot may already include a buffered event. Totals, not deltas,
      // keep duplicates and snapshot overlap from incrementing usage twice.
      const usage = old ? {
        calls: Math.max(old.calls, event.total.calls),
        tokens: Math.max(old.tokens, event.total.tokens),
        costUsd: Math.max(old.costUsd, event.total.costUsd),
        elapsedMs: Math.max(old.elapsedMs, event.total.elapsedMs),
      } : event.total
      return { ...previous, usage }
    }
    case 'turn_settled': return { ...previous, nodes: [] }
    default: return previous
  }
}

function ActivityFeedback({ activity }: { activity: Activity }) {
  const validation = activity.validation
  const reviews = activity.reviews ?? []
  const lenses = Object.entries(activity.lenses ?? {})
  const reviewDetails = (review: Review) => <>
    <p>{review.summary}</p>
    {review.blockers.map((finding, i) => <p key={'blocker-' + i}>Blocker: {finding}</p>)}
    {review.suggestions.map((finding, i) => <p key={'suggestion-' + i}>Suggestion: {finding}</p>)}
  </>
  return <>
    {validation && <details className="activity-feedback">
      <summary>Native validation: {validation.needsRepair ? 'Needs repair' : 'Passed'}</summary>
      {validation.feedback.diagnostics.map((d, i) => <p key={i}>{d.path ? d.path + ': ' : ''}{d.code} — {d.message}</p>)}
      {validation.feedback.protectionUnverified && <p>Protected canon verification incomplete.</p>}
      {validation.feedback.milestoneReadiness && <p>Milestone readiness: {validation.feedback.milestoneReadiness.minimum}</p>}
      {!validation.needsRepair && !validation.feedback.milestoneReadiness && <p>No native validation issues.</p>}
    </details>}
    {reviews.length > 0 && <details className="activity-feedback">
      <summary>Editorial review: {reviews.some(r => r.verdict === 'revise' || r.blockers.length) ? 'Revise' : 'Pass'}</summary>
      {reviews.map((review, i) => <div key={i}>{reviewDetails(review)}</div>)}
    </details>}
    {lenses.map(([lens, review]) => <details key={lens} className="activity-feedback">
      <summary>Editorial {nodeLabel(lens)}: {review.verdict === 'pass' ? 'Pass' : 'Revise'}</summary>
      {reviewDetails(review)}
    </details>)}
  </>
}

function MessageSummary({ message }: { message: ThreadView['messages'][number] }) {
  if (!message.payloadJson) return null
  try {
    const { usage, status, rescueRef, awaitingSettlement } = JSON.parse(message.payloadJson)
    if (message.kind === 'steering') return <small className="muted" role="status">{status === 'delivered' ? (awaitingSettlement ? 'Delivered · awaiting checkpoint settlement' : 'Delivered') : 'Pending'}</small>
    if (message.kind !== 'turn_summary') return null
    return <>
      {usage && typeof usage.costUsd === 'number' && <small className="muted">{usage.calls} calls · {usage.tokens} tokens · ${usage.costUsd.toFixed(4)}</small>}
      {status === 'cancelled' && <div className="muted">Thread retained at <code>{message.commitSha}</code>
        {rescueRef && <p>Rescue ref: <code>{rescueRef}</code></p>}</div>}
    </>
  } catch { return null }
}

export function ThreadChatView({ view, activity, mode, setMode, prompt, setPrompt, submit, pending, error, connection, control, respond, openDiff }:
  { view?: ThreadView; activity: Activity; mode: CreativeMode; setMode: (mode: CreativeMode) => void
    prompt: string; setPrompt: (prompt: string) => void; submit: () => void; pending: boolean; error?: string
    connection: string; respond?: (checkpointId: string, response: ResumeResponse) => void; openDiff?: (diff: StagedDiff | string) => void; control: (action: 'pause' | 'cancel' | 'resume') => void }) {
  const inspection = view?.inspection
  const usage = activity.usage ?? inspection?.usage
  const [confirmCancel, setConfirmCancel] = useState(false)
  const active = view?.busy || inspection?.status === 'active'
  const resumable = inspection?.status === 'paused' || inspection?.status === 'interrupted'
  const canContinue = resumable && !inspection?.pendingAuthorPrompt
  const canCompose = Boolean(view) && !resumable
  useEffect(() => { if (!active && !resumable) setConfirmCancel(false) }, [active, resumable])
  function onSubmit(event: FormEvent) { event.preventDefault(); if (prompt.trim() && canCompose && !pending) submit() }
  return <>
    <div className="transcript" aria-live="polite">
      {view?.messages.map(message => <article key={message.id}><small className="muted">{nodeLabel(message.kind)}</small><p>{message.body}</p><MessageSummary message={message} />{message.commitSha && openDiff && <Button variant="ghost" size="sm" onClick={() => openDiff(message.commitSha!)}>Review commit</Button>}</article>)}
      {view && !view.messages.length && <div className="empty"><MessageSquare size={26} /><strong>Your conversation starts here</strong>
        <p>Describe the Story you want to develop or a change to make.</p></div>}
      {inspection?.pendingAuthorPrompt && !active && resumable && respond && <AuthorPromptCard
        key={inspection.checkpointId} inspection={inspection} disabled={pending} openDiff={openDiff}
        submit={response => respond(inspection.checkpointId!, response)} />}
      {!active && !resumable && inspection && <ActivityFeedback activity={activity} />}
      {!view && <PanelSkeleton label="Loading Thread…" />}
    </div>
    {(active || resumable) && <div className="turn-activity" role="status">
      <strong>{active ? 'Turn running' : 'Turn ' + inspection?.status}</strong>
      {activity.nodes.length > 0 && <span>{activity.nodes.map(nodeLabel).join(' · ')}</span>}
      {activity.unit && <span>Work unit: {activity.unit}</span>}
      {Boolean(activity.reviewRound) && <span>Review round {activity.reviewRound}</span>}
      <ActivityFeedback activity={activity} />
      {usage && <span>{usage.calls} calls · {usage.tokens} tokens · ${usage.costUsd.toFixed(4)}</span>}
      {inspection?.pendingAuthorPrompt && !active && <span>Waiting for author: {nodeLabel(inspection.pendingAuthorPrompt.kind)}</span>}
      {active && inspection?.pauseRequested && <span>Pause requested · waiting for the active node to finish</span>}
      <div className="actions">
        {inspection?.draftSha && openDiff && <Button variant="ghost" size="sm" onClick={() => openDiff(inspection.draftSha!)}>Review staged draft</Button>}
        {active && <Button size="sm" variant="secondary" disabled={pending || inspection?.pauseRequested} onClick={() => control('pause')}>{inspection?.pauseRequested ? 'Pausing…' : 'Pause'}</Button>}
        {canContinue && !active && <Button size="sm" disabled={pending} onClick={() => control('resume')}>Resume</Button>}
        <Button size="sm" variant="ghost" disabled={pending || confirmCancel} onClick={() => setConfirmCancel(true)}>Cancel Turn</Button>
        {confirmCancel && <div role="group" aria-label="Confirm cancellation">
          <p>Stop this Turn? Committed progress stays on the Thread; uncommitted changes are rescued when present.</p>
          <Button size="sm" variant="destructive" disabled={pending} onClick={() => { setConfirmCancel(false); control('cancel') }}>Confirm Cancel</Button>
          <Button size="sm" variant="ghost" onClick={() => setConfirmCancel(false)}>Keep working</Button>
        </div>}
      </div>
    </div>}
    {error && <p className="error" role="alert">{error}</p>}
    <form className="composer" onSubmit={onSubmit}>
      <textarea aria-label={active ? 'Steering' : 'Author prompt'} value={prompt} onChange={e => setPrompt(e.target.value)}
        placeholder={active ? 'Steer remaining work…' : 'Describe what to develop…'} disabled={!canCompose || pending} maxLength={100_000} />
      <div className="actions">
        <label>Creative mode <select value={mode} disabled={active || pending || resumable} onChange={e => setMode(e.target.value as CreativeMode)}>
          <option value="collaborative">Collaborative</option><option value="autonomous">Autonomous</option>
        </select></label>
        <span className="muted connection">{connection}</span>
        <Button type="submit" disabled={!canCompose || pending || !prompt.trim()}>{active ? 'Send Steering' : 'Send'}</Button>
      </div>
    </form>
  </>
}

export function ThreadChat({ threadId, openDiff }: { threadId: string; openDiff?: (diff: StagedDiff | string) => void }) {
  const client = useQueryClient()
  const queryKey = ['thread', threadId]
  const [connection, setConnection] = useState<ConnectionState>('connecting')
  const query = useQuery({ queryKey, queryFn: ({ signal }) => getThreadView(threadId, false, signal),
    enabled: connection !== 'unauthorized', retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false })
  const [liveActivity, setActivity] = useState<Activity>()
  const [selectedMode, setMode] = useState<CreativeMode>()
  const [prompt, setPrompt] = useState('')
  useEffect(() => {
    return subscribeThreadEvents(threadId, {
      onSnapshot: view => {
        void client.cancelQueries({ queryKey: ['thread', threadId] })
        client.setQueryData(['thread', threadId], view)
        setActivity(activityFromSnapshot(view))
      },
      onProgress: data => {
        setActivity(previous => applyActivityEvent(previous ?? activityFromSnapshot(
          client.getQueryData<ThreadView>(['thread', threadId]) ?? { inspection: null, messages: [], busy: false, defaultMode: 'collaborative' }), data))
        if (threadEventRefreshesView(data)) void client.invalidateQueries({ queryKey: ['thread', threadId] })
      },
      onConnection: setConnection,
    })
  }, [client, threadId])
  // Durable fetches must not erase a newer live review or usage event.
  const activity = connection === 'live' && liveActivity && (query.data?.busy || query.data?.inspection?.status === 'active') ? liveActivity :
    query.data ? activityFromSnapshot(query.data) : { nodes: [] }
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
  return <ThreadChatView view={query.data} activity={activity} mode={mode} setMode={setMode} prompt={prompt}
    setPrompt={setPrompt} submit={() => mutation.mutate('send')} pending={mutation.isPending}
    error={mutation.error?.message ?? query.error?.message} connection={connectionLabel} control={action => mutation.mutate(action)}
    respond={(checkpointId, response) => mutation.mutate({ checkpointId, response })} openDiff={openDiff} />
}
