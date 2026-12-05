import { UsageSummary } from './usage-summary'
import { Check, CheckCircle2, ChevronRight, Circle, GitCompare, LoaderCircle, PauseCircle, TriangleAlert, XCircle } from 'lucide-react'
import type { InspectorSelection, TraceHighlight } from '../lib/story-inspector'
import type { StagedDiff } from './author-prompt-card'
import type { TraceStep, TurnTrace } from '../lib/turn-trace'
import { Button } from './ui/button'
import { Trace, TraceLine, TraceIcon, TraceTitle, TraceDescription, TraceCollapsible, TraceCollapsibleTrigger, TraceCollapsibleContent } from './ui/trace'

export type TraceNavigation = {
  threadId?: string
  graphAvailable?: boolean
  onHighlight?: (highlight: TraceHighlight | null) => void
  onNavigate?: (selection: InspectorSelection) => void
}

export type TracePin = { traceId: string; seq: number }

export function ThreadTrace({ trace, active = false, children, committedUnits, diffAction, threadId, onHighlight, onNavigate, graphAvailable = true, approval, pin, onPinChange }:
  TraceNavigation & { trace: TurnTrace; approval?: StagedDiff; active?: boolean; children?: React.ReactNode; committedUnits?: number; diffAction?: () => void; pin?: TracePin; onPinChange: (pin: TracePin | undefined) => void }) {
  function highlight(step: TraceStep, pin: boolean) {
    if (threadId) onHighlight?.({ threadId, paths: step.paths ?? [], milestoneId: step.milestoneId, pinned: pin })
  }
  const completed = !active && trace.status === 'completed'
  const OutcomeIcon = active ? LoaderCircle : completed ? CheckCircle2 : trace.status === 'cancelled' ? XCircle
    : trace.status === 'paused' ? PauseCircle : TriangleAlert
  const stepCount = trace.steps.length + trace.omittedSteps
  return <section className={"min-w-0 rounded-lg px-2 py-1.5 " + (completed ? 'bg-verified-bg/35' : 'bg-muted/40')} aria-label={active ? 'Active Trace' : 'Settled Trace'}>
    <TraceCollapsible defaultOpen={active} key={active ? 'live' : 'settled'}>
      <div className="flex min-w-0 items-center gap-1">
        <TraceCollapsibleTrigger className="group flex-1 flex-wrap items-center gap-x-2 gap-y-0.5 px-1 py-1 text-xs text-muted-foreground hover:bg-muted/50">
          <ChevronRight className="size-3.5 shrink-0 transition-transform group-aria-expanded:rotate-90 motion-reduce:transition-none" aria-hidden="true" />
          <span className={'inline-flex items-center gap-1.5 whitespace-nowrap font-medium ' + (completed ? 'text-verified' : 'text-foreground')}>
            <OutcomeIcon className={'size-4 shrink-0 ' + (active ? 'animate-spin motion-reduce:animate-none' : '')} aria-hidden="true" />
            {active ? 'Turn running' : 'Turn ' + trace.status}
          </span>
          <span className="whitespace-nowrap">{stepCount} {stepCount === 1 ? 'step' : 'steps'}</span>
          {!active && <>
            <span>{committedUnits === undefined ? 'Committed units unknown' : committedUnits + ' Work unit' + (committedUnits === 1 ? '' : 's') + ' committed'}</span>
            <UsageSummary usage={trace.usage} compact />
          </>}
          {trace.incompleteAfterCrash && <span>Incomplete after crash</span>}
        </TraceCollapsibleTrigger>
        {diffAction && <Button type="button" variant="ghost" size="xs" onClick={diffAction}><GitCompare aria-hidden="true" />Review commit</Button>}
      </div>
      <TraceCollapsibleContent className="px-2 pt-2 pb-1">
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
        {trace.commitSha && <p className="break-all text-xs text-muted-foreground">Checkpoint: {trace.commitSha}</p>}
        {!active && <p className="mt-2 text-xs text-muted-foreground"><UsageSummary usage={trace.usage} /></p>}
        {children}
      </TraceCollapsibleContent>
    </TraceCollapsible>
    {active && <p className="px-2 pb-1 text-xs text-muted-foreground"><UsageSummary usage={trace.usage} /></p>}
  </section>
}
