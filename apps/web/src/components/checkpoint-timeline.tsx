import { UsageSummary } from './usage-summary'
import { useState } from 'react'
import type { ThreadCheckpointSummary } from '@noveltea/engine'
import type { ThreadView } from '../lib/turn-service'
import { AuthorPromptCard, type ResumeResponse } from './author-prompt-card'
import { Button } from './ui/button'
import { Badge } from './ui/badge'
import { Dialog, DialogContent, DialogTitle } from './ui/dialog'
import { Input } from './ui/input'
import { Field, FieldLabel } from './ui/field'

type VerifiedCheckpoint = ThreadCheckpointSummary & { commitSha: string }
type Props = {
  readOnly?: boolean
  view: ThreadView
  openDiff: (sha: string) => void
  openRead: (sha: string) => void
  fork: (id: string, title: string) => Promise<void>
  rewind: (id: string, response: ResumeResponse) => Promise<void>
}
export function CheckpointTimeline({ view, openDiff, openRead, fork, rewind, readOnly = false }: Props) {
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
  return <div className="story-inspector-body p-2 flex flex-col gap-1.5 min-w-0 [&>*]:shrink-0 [&_details_summary]:cursor-pointer [&_h3]:font-semibold [&_h3]:mb-1 checkpoint-timeline">
    {view.ancestry && <details className="wrap-anywhere text-muted-foreground text-[12px]" open>
      <summary>Fork ancestry</summary>
      <p>Parent Thread: <code>{view.ancestry.parentThreadId}</code></p>
      <p>Source checkpoint: <code>{view.ancestry.checkpointId}</code></p>
      <p>Source commit: <code>{view.ancestry.commitSha}</code></p>
    </details>}
    {!checkpoints.length && <p className="p-1.5 text-muted-foreground text-[12px]">No checkpoints yet. Start a Turn to create history.</p>}
    {checkpoints.map(checkpoint => {
      const current = checkpoint.checkpointId === view.inspection?.checkpointId
      const verified = checkpoint.commitSha ? { ...checkpoint, commitSha: checkpoint.commitSha } : undefined
      const authorPause = checkpoint.next.includes('await_author') && checkpoint.pendingAuthorPrompt
      return <article className="checkpoint-row [&_summary]:cursor-pointer grid gap-[3px] py-1.5 border-b border-border wrap-anywhere" key={checkpoint.checkpointId} aria-label={'Checkpoint ' + checkpoint.checkpointId}>
        <div className="flex flex-wrap gap-1">{current && <Badge>Current</Badge>}<Badge variant="secondary">{authorPause ? 'Await author · ' + authorPause.kind.replaceAll('_', ' ') :
          checkpoint.draftSha ? 'Draft checkpoint' : checkpoint.commitSha ? 'Committed checkpoint' : 'Execution checkpoint'}</Badge></div>
        <div className="text-muted-foreground text-[12px]">{checkpoint.createdAt ?? 'Unknown time'} · Step {checkpoint.step ?? '—'} · <code>{(checkpoint.draftSha ?? checkpoint.commitSha ?? checkpoint.checkpointId).slice(0, 8)}</code></div>
        {checkpoint.plan[0] && <div className="wrap-anywhere">{checkpoint.plan[0].title ?? checkpoint.plan[0].objective} · {checkpoint.plan[0].status}{checkpoint.plan.length > 1 && <span className="text-muted-foreground text-[12px]"> · +{checkpoint.plan.length - 1} work units</span>}</div>}
        <div className="text-muted-foreground text-[12px]"><UsageSummary usage={checkpoint.usage} elapsed compact /></div>
        <details className="text-muted-foreground text-[12px]"><summary>Revision details</summary>
          <div>Checkpoint <code>{checkpoint.checkpointId}</code></div>
          <div>Parent <code>{checkpoint.parentCheckpointId ?? 'None'}</code></div>
          {checkpoint.commitSha && <div>Commit <code>{checkpoint.commitSha}</code></div>}
          {checkpoint.draftSha && <div>Draft <code>{checkpoint.draftSha}</code></div>}
          {checkpoint.plan.length > 1 && <ul>{checkpoint.plan.map((unit, i) => <li key={i}>{unit.title ?? unit.objective} · {unit.status}</li>)}</ul>}
        </details>
        <div className="flex items-center gap-0.5 flex-wrap flex-wrap">
          {verified && <Button size="xs" variant="ghost" onClick={() => openDiff(verified.commitSha)}>Inspect commit diff</Button>}
          {checkpoint.draftSha && <Button size="xs" variant="ghost" onClick={() => openDiff(checkpoint.draftSha!)}>Inspect draft diff</Button>}
          {verified && <Button size="xs" variant="ghost" onClick={() => openRead(verified.commitSha)}>Read commit</Button>}
          {checkpoint.draftSha && <Button size="xs" variant="ghost" onClick={() => openRead(checkpoint.draftSha!)}>Read draft</Button>}
          {!readOnly && verified && <Button size="xs" variant="secondary" disabled={pending} onClick={() => choose('fork', verified)}>Fork</Button>}
          {!readOnly && verified && !current && authorPause && <Button size="xs" variant="secondary" disabled={active || pending} onClick={() => choose('rewind', verified)}>Rewind</Button>}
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
          {error && <p role="alert" className="text-destructive p-3 wrap-anywhere">{error}</p>}
          <Button variant="ghost" disabled={pending} onClick={() => select(undefined)}>Cancel</Button>
        </DialogContent></Dialog>}
      </article>
    })}
  </div>
}
