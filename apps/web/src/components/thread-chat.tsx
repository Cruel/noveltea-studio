import { useEffect, useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { MessageSquare } from 'lucide-react'
import type { ServiceEvent, ThreadView, CreativeMode } from '../lib/turn-service'
import { getThreadView, postTurn, postResume } from '../lib/turn-client'
import { Button } from './ui/button'
import { AuthorPromptCard, type ResumeResponse, type StagedDiff } from './author-prompt-card'

type Activity = { nodes: string[]; unit?: string; reviewRound?: number }
const nodeLabel = (node: string) => node.replaceAll('_', ' ').replace(':', ' · ')
const nodeKey = (event: { node: string; lens?: string }) => event.lens ? event.node + ':' + event.lens : event.node

export function activityFromSnapshot(view: ThreadView): Activity {
  const inspection = view.inspection
  return { nodes: inspection?.status === 'active' ? [...inspection.activeNodes] : [],
    unit: inspection?.activeUnits[0]?.title ?? inspection?.activeUnits[0]?.objective,
    reviewRound: inspection?.reviewRound }
}

export function applyActivityEvent(previous: Activity, event: ServiceEvent): Activity {
  switch (event.type) {
    case 'turn_started': return { nodes: [] }
    case 'node_started': return { ...previous, nodes: [...new Set([...previous.nodes, nodeKey(event)])] }
    case 'node_completed': return { ...previous, nodes: previous.nodes.filter(node => node !== nodeKey(event)) }
    case 'unit_dispatched': return { ...previous, unit: event.unit.title ?? event.unit.objective, reviewRound: 0 }
    case 'review_completed': return { ...previous, reviewRound: event.reviewRound }
    case 'turn_settled': return { nodes: [] }
    default: return previous
  }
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
      {!view && <p className="hint">Loading Thread…</p>}
    </div>
    {(active || resumable) && <div className="turn-activity" role="status">
      <strong>{active ? 'Turn running' : 'Turn ' + inspection?.status}</strong>
      {activity.nodes.length > 0 && <span>{activity.nodes.map(nodeLabel).join(' · ')}</span>}
      {activity.unit && <span>Work unit: {activity.unit}</span>}
      {Boolean(activity.reviewRound) && <span>Review round {activity.reviewRound}</span>}
      {inspection && <span>{inspection.usage.calls} calls · {inspection.usage.tokens} tokens · ${inspection.usage.costUsd.toFixed(4)}</span>}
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
  const query = useQuery({ queryKey, queryFn: () => getThreadView(threadId),
    // Catch up usage while active even if a proxy buffers the stream.
    refetchInterval: q => q.state.data?.busy ? 1500 : false })
  const [activity, setActivity] = useState<Activity>({ nodes: [] })
  const [connection, setConnection] = useState('Connecting…')
  const [selectedMode, setMode] = useState<CreativeMode>()
  const [prompt, setPrompt] = useState('')
  useEffect(() => {
    const source = new EventSource('/api/threads/' + encodeURIComponent(threadId) + '/events')
    const snapshot = (event: MessageEvent<string>) => {
      const view = JSON.parse(event.data) as ThreadView
      client.setQueryData(['thread', threadId], view)
      setActivity(activityFromSnapshot(view))
      setConnection('Live')
    }
    const progress = (event: MessageEvent<string>) => {
      const data = JSON.parse(event.data) as ServiceEvent
      if (data.threadId !== threadId) return
      setActivity(previous => applyActivityEvent(previous, data))
      if (['thread_changed', 'steering_changed', 'turn_settled', 'usage_updated', 'checkpoint_committed', 'author_prompt_ready', 'review_completed', 'node_started', 'node_completed'].includes(data.type))
        void client.invalidateQueries({ queryKey: ['thread', threadId] })
    }
    source.addEventListener('snapshot', snapshot)
    source.addEventListener('progress', progress)
    source.onerror = () => { setConnection('Reconnecting…'); void client.invalidateQueries({ queryKey: ['thread', threadId] }) }
    return () => source.close()
  }, [client, threadId])
  useEffect(() => {
    if (query.data) setActivity(activityFromSnapshot(query.data))
  }, [query.data])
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
    error={mutation.error?.message ?? query.error?.message} connection={connection} control={action => mutation.mutate(action)}
    respond={(checkpointId, response) => mutation.mutate({ checkpointId, response })} openDiff={openDiff} />
}
