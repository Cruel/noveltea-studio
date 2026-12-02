import { Check, CheckCircle2, ChevronRight, Circle, LoaderCircle, TriangleAlert } from 'lucide-react'
import type { InspectorSelection, TraceHighlight } from '../lib/story-inspector'
import type { StagedDiff } from './author-prompt-card'
import type { TraceStep, TurnTrace } from '../lib/turn-trace'
import { Button } from './ui/button'
import { Badge } from './ui/badge'
import { Trace, TraceLine, TraceIcon, TraceTitle, TraceDescription, TraceCollapsible, TraceCollapsibleTrigger, TraceCollapsibleContent } from './ui/trace'

export type TraceNavigation = {
  threadId?: string
  graphAvailable?: boolean
  onHighlight?: (highlight: TraceHighlight | null) => void
  onNavigate?: (selection: InspectorSelection) => void
}

export type TracePin = { traceId: string; seq: number }

export function ThreadTrace({ trace, active = false, children, threadId, onHighlight, onNavigate, graphAvailable = true, approval, pin, onPinChange }:
  TraceNavigation & { trace: TurnTrace; approval?: StagedDiff; active?: boolean; children?: React.ReactNode; pin?: TracePin; onPinChange: (pin: TracePin | undefined) => void }) {
  function highlight(step: TraceStep, pin: boolean) {
    if (threadId) onHighlight?.({ threadId, paths: step.paths ?? [], milestoneId: step.milestoneId, pinned: pin })
  }
  const completed = !active && trace.status === 'completed'
  return <section className={"min-w-0 rounded-lg p-3 " + (completed ? 'bg-verified-bg/35' : 'bg-muted/40')} aria-label={active ? 'Active Trace' : 'Settled Trace'}>
    <TraceCollapsible defaultOpen={active}>
      <TraceCollapsibleTrigger className="w-full items-center font-medium"><ChevronRight className="size-4 shrink-0" />
        <span className={completed ? 'flex items-center gap-1.5 text-verified' : undefined}>{completed && <CheckCircle2 className="size-4 shrink-0" aria-hidden="true" />}{active ? 'Turn running' : 'Turn ' + trace.status}</span><Badge variant="outline">{trace.steps.length} steps</Badge>{trace.incompleteAfterCrash && <Badge variant="outline">Incomplete after crash</Badge>}
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent className="pt-2">
        {trace.incompleteAfterCrash && <p role="status" className="text-sm text-muted-foreground">In-memory steps prior to the worker crash were not recorded. Showing durable Checkpoint facts only.</p>}
        {trace.truncated && <p className="text-xs text-muted-foreground">{trace.omittedSteps ? trace.omittedSteps + ' earlier steps omitted from this bounded Trace.' : 'Some Trace details were shortened.'}</p>}
        <Trace>
          {trace.steps.map(step => {
            const selectable = Boolean(threadId && (step.paths?.length || step.milestoneId))
            const pinned = pin?.traceId === trace.id && pin.seq === step.seq
            return <TraceLine key={step.seq} status={step.status === 'running' && active ? 'running' : step.status === 'error' ? 'error' : undefined}>
              <TraceIcon>{step.status === 'running' && active ? <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" /> :
                step.status === 'error' ? <TriangleAlert className="size-4 text-destructive" /> : step.status === 'completed' ? <Check className="size-4" /> : <Circle className="size-3" />}</TraceIcon>
              <div className="min-w-0 break-words">
                {selectable ? <button type="button" className="text-left rounded-sm focus-visible:outline-2" aria-pressed={pinned}
                  onMouseEnter={() => { if (!pin) highlight(step, false) }}
                  onMouseLeave={() => { if (!pin) onHighlight?.(null) }}
                  onClick={() => { if (pinned) { onPinChange(undefined); onHighlight?.(null) } else { onPinChange({ traceId: trace.id, seq: step.seq }); highlight(step, true) } }}>
                  <TraceTitle>{step.title}</TraceTitle></button> : <TraceTitle>{step.title}</TraceTitle>}
                {step.details?.length ? <TraceDescription>{step.details.map((detail, i) => <p key={i}>{detail}</p>)}</TraceDescription> : null}
                {step.paths?.length ? <TraceCollapsible><TraceCollapsibleTrigger className="text-xs text-muted-foreground">{step.paths.length} changed files</TraceCollapsibleTrigger>
                  <TraceCollapsibleContent>{step.paths.map(path => <div key={path} className="flex flex-wrap items-center gap-1 text-xs">
                    <span className="break-all">{path}</span>{threadId && onNavigate && <Button variant="ghost" size="xs" onClick={() => onNavigate({ threadId, tab: 'explorer', path, revision: step.commitSha ?? step.draftSha })}>Open file</Button>}
                  </div>)}</TraceCollapsibleContent></TraceCollapsible> : null}
                {threadId && onNavigate && <div className="flex flex-wrap gap-1">
                  {graphAvailable && step.milestoneId && <Button variant="ghost" size="xs" onClick={() => onNavigate({ threadId, tab: 'graph', recordId: step.milestoneId })}>Focus in Graph</Button>}
                  {(step.commitSha || step.draftSha) && <Button variant="ghost" size="xs" onClick={() => onNavigate({ threadId, tab: 'diff', revision: step.draftSha && step.draftSha === approval?.draftSha ? approval : step.commitSha ?? step.draftSha })}>Review {step.commitSha ? 'commit' : 'draft'}</Button>}
                </div>}
              </div>
            </TraceLine>
          })}
        </Trace>
        <p className="mt-2 text-xs text-muted-foreground">{trace.usage.calls} calls · {trace.usage.tokens} tokens · ${trace.usage.costUsd.toFixed(4)}</p>
        {trace.commitSha && <p className="break-all text-xs text-muted-foreground">Checkpoint: {trace.commitSha}</p>}
      </TraceCollapsibleContent>
    </TraceCollapsible>
    {children}
  </section>
}
