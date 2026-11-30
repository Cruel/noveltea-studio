import { useState } from 'react'
import type { ThreadCheckpointSummary } from '@noveltea/engine'
import type { ThreadView } from '../lib/turn-service'
import { AuthorPromptCard, type ResumeResponse } from './author-prompt-card'
import { Button } from './ui/button'
import { Card, CardContent } from './ui/card'
import { Badge } from './ui/badge'
import { Dialog, DialogContent, DialogTitle } from './ui/dialog'
import { Input } from './ui/input'
import { Field, FieldLabel } from './ui/field'

type VerifiedCheckpoint = ThreadCheckpointSummary & { commitSha: string }
type Props = {
  readOnly?: boolean
  view: ThreadView
  openDiff: (sha: string) => void
  fork: (id: string, title: string) => Promise<void>
  rewind: (id: string, response: ResumeResponse) => Promise<void>
}
export function CheckpointTimeline({ view, openDiff, fork, rewind, readOnly = false }: Props) {
  const [selection, select] = useState<{ kind: 'fork' | 'rewind'; checkpoint: VerifiedCheckpoint }>()
  const [title, setTitle] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const active = view.busy || view.inspection?.status === 'active'
  const checkpoints = view.inspection?.checkpoints ?? []
  async function run(action: () => Promise<void>) {
    setPending(true); setError('')
    try { await action(); select(undefined) }
    catch (e) { setError(e instanceof Error ? e.message : 'Checkpoint action failed') }
    finally { setPending(false) }
  }
  function choose(kind: 'fork' | 'rewind', checkpoint: VerifiedCheckpoint) {
    setTitle(''); setError(''); select({ kind, checkpoint })
  }
  return <div className="story-inspector-body checkpoint-timeline">
    {view.ancestry && <Card size="sm"><CardContent className="wrap-anywhere">
      <strong>Fork ancestry</strong>
      <p>Parent Thread: <code>{view.ancestry.parentThreadId}</code></p>
      <p>Source checkpoint: <code>{view.ancestry.checkpointId}</code></p>
      <p>Source commit: <code>{view.ancestry.commitSha}</code></p>
    </CardContent></Card>}
    {!checkpoints.length && <p className="hint">No checkpoints yet. Start a Turn to create history.</p>}
    {checkpoints.map(checkpoint => {
      const current = checkpoint.checkpointId === view.inspection?.checkpointId
      const verified = checkpoint.commitSha ? { ...checkpoint, commitSha: checkpoint.commitSha } : undefined
      const authorPause = checkpoint.next.includes('await_author') && checkpoint.pendingAuthorPrompt
      return <Card role="article" key={checkpoint.checkpointId} aria-label={'Checkpoint ' + checkpoint.checkpointId} size="sm"><CardContent className="grid gap-1 wrap-anywhere">
        <div className="flex flex-wrap gap-1">{current && <Badge>Current</Badge>}<Badge variant="secondary">{authorPause ? 'Await author · ' + authorPause.kind.replaceAll('_', ' ') :
          checkpoint.draftSha ? 'Draft checkpoint' : checkpoint.commitSha ? 'Committed checkpoint' : 'Execution checkpoint'}</Badge></div>
        <div className="muted">{checkpoint.createdAt ?? 'Unknown time'} · Step {checkpoint.step ?? '—'}</div>
        <div>Checkpoint <code title={checkpoint.checkpointId}>{checkpoint.checkpointId.slice(0, 12)}</code></div>
        <div>Parent <code title={checkpoint.parentCheckpointId ?? undefined}>{checkpoint.parentCheckpointId?.slice(0, 12) ?? 'None'}</code></div>
        {checkpoint.commitSha && <div>Commit <code title={checkpoint.commitSha}>{checkpoint.commitSha.slice(0, 12)}</code></div>}
        {checkpoint.draftSha && <div>Draft <code title={checkpoint.draftSha}>{checkpoint.draftSha.slice(0, 12)}</code></div>}
        {checkpoint.plan.map((unit, i) => <div className="muted" key={i}>{unit.title ?? unit.objective} · {unit.status}</div>)}
        <div className="muted">{checkpoint.usage.calls} calls · {checkpoint.usage.tokens} tokens · ${checkpoint.usage.costUsd.toFixed(4)} · {checkpoint.usage.elapsedMs} ms</div>
        <div className="actions flex-wrap">
          {verified && <Button size="sm" variant="ghost" onClick={() => openDiff(verified.commitSha)}>Inspect commit diff</Button>}
          {checkpoint.draftSha && <Button size="sm" variant="ghost" onClick={() => openDiff(checkpoint.draftSha!)}>Inspect draft diff</Button>}
          {!readOnly && verified && <Button size="sm" variant="secondary" disabled={pending} onClick={() => choose('fork', verified)}>Fork</Button>}
          {!readOnly && verified && !current && authorPause && <Button size="sm" variant="secondary" disabled={active || pending} onClick={() => choose('rewind', verified)}>Rewind</Button>}
        </div>
        {!readOnly && selection?.checkpoint.checkpointId === checkpoint.checkpointId && <Dialog open onOpenChange={open => { if (!open && !pending) select(undefined) }}><DialogContent showCloseButton={!pending} className="max-h-[90dvh] overflow-auto wrap-anywhere sm:max-w-lg">
          <DialogTitle>{selection.kind === 'fork' ? 'Fork Thread' : 'Rewind Thread'}</DialogTitle>
          <p>Checkpoint <code>{selection.checkpoint.checkpointId}</code></p>
          {selection.kind === 'fork' ? <form className="grid gap-3" onSubmit={e => { e.preventDefault(); if (title.trim() && !pending) void run(() => fork(selection.checkpoint.checkpointId, title.trim())) }}>
            <p>Create an independent Thread at this exact revision. The source Thread is unchanged.</p>
            <Field><FieldLabel htmlFor="fork-title">Thread title</FieldLabel><Input id="fork-title" autoFocus required maxLength={200} value={title} onChange={e => setTitle(e.target.value)} disabled={pending} /></Field>
            <Button type="submit" disabled={pending || !title.trim()}>Create fork</Button>
          </form> : <>
            <p>Submit a new response to continue this Thread from the selected checkpoint. Later history is retained, but the current revision will change.</p>
            <AuthorPromptCard key={selection.checkpoint.checkpointId} inspection={selection.checkpoint}
              disabled={active || pending || selection.checkpoint.checkpointId === view.inspection?.checkpointId}
              submit={response => { void run(() => rewind(selection.checkpoint.checkpointId, response)) }} />
          </>}
          {error && <p role="alert" className="error">{error}</p>}
          <Button variant="ghost" disabled={pending} onClick={() => select(undefined)}>Cancel</Button>
        </DialogContent></Dialog>}
      </CardContent></Card>
    })}
  </div>
}
