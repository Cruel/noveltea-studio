import type { TurnEvent, ThreadInspection } from '@noveltea/engine'
import { z } from 'zod'

const tokenBreakdownSchema = z.object({
  input: z.number().int().nonnegative(), cacheRead: z.number().int().nonnegative(),
  cacheWrite: z.number().int().nonnegative(), output: z.number().int().nonnegative(),
})
const usageSchema = z.object({ calls: z.number().nonnegative(), tokens: z.number().nonnegative(),
  costUsd: z.number().nonnegative(), elapsedMs: z.number().nonnegative(), tokenBreakdown: tokenBreakdownSchema.optional() })
const sha = z.string().regex(/^[a-f0-9]{40,64}$/)
const stepSchema = z.object({
  seq: z.number().int().positive(),
  kind: z.enum(['start', 'node', 'unit', 'draft', 'validation', 'review', 'prompt', 'checkpoint', 'settlement']),
  title: z.string(), status: z.enum(['running', 'completed', 'error']).optional(),
  node: z.string().optional(), milestoneId: z.string().optional(), paths: z.array(z.string()).optional(),
  draftSha: sha.optional(), commitSha: sha.optional(), details: z.array(z.string()).optional(),
  detailCounts: z.object({ blockers: z.number().int().nonnegative().optional(), suggestions: z.number().int().nonnegative().optional(), diagnostics: z.number().int().nonnegative().optional() }).optional(),
})
const traceSchema = z.object({
  id: z.string(), sequence: z.number().int().nonnegative(), steps: z.array(stepSchema).max(64),
  usage: usageSchema, omittedSteps: z.number().int().nonnegative(), truncated: z.boolean(),
  status: z.enum(['active', 'paused', 'completed', 'cancelled', 'interrupted']),
  checkpointId: z.string().optional(), commitSha: sha.optional(), incompleteAfterCrash: z.boolean().optional(),
})
export type TraceStep = z.infer<typeof stepSchema>
export type TurnTrace = z.infer<typeof traceSchema>
export type TraceVersion = { epoch: string; sequence: number }
const emptyUsage = { calls: 0, tokens: 0, costUsd: 0, elapsedMs: 0 }
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length
// Reserve space for the enclosing summary, including the existing usage and status fields.
const MAX_BYTES = 15 * 1024
const label = (value: string) => value.replaceAll('_', ' ')
const lensLabel = (lens: 'continuity' | 'fairness' | 'voice') => lens === 'fairness' ? 'player experience' : lens === 'voice' ? 'narrative craft' : 'continuity'
const redactAndTruncateDisplayText = (value: string) => value
  .replace(/(?:[A-Za-z]:[\\/]|(?:^|[\s("'=])\/)[^\s"'<>]+/g, ' [path redacted]')
  .replace(/(["'](?:api[_ -]?key|access[_ -]?token|secret|password|authorization)["']\s*:\s*)(["'])(?:\\.|(?!\2).)*?\2/gi, '$1"[credential redacted]"')
  .replace(/(?:Bearer\s+|(?:api[_ -]?key|access[_ -]?token|secret|password)\s*[:=]\s*)[^\s,;]+/gi, '[credential redacted]')
  .replace(/\b(?:sk-|gh[pousr]_|github_pat_|glpat-)[\w-]+/g, '[credential redacted]')
  .slice(0, 400)
const paths = (values: readonly string[]) => [...new Set(values.filter(path =>
  path.length <= 256 && /^[\w.][\w. /-]*$/.test(path) && !path.split('/').some(part => part === '..' || part === '.')
  && !path.split('/').some(part => part.startsWith('.') || /^(?:credentials?|secrets?|auth|tokens?)(?:\.|$)/i.test(part))))].slice(0, 32)
const validSha = (value: string) => sha.safeParse(value).success ? value : undefined
const maxUsage = (old: TurnTrace['usage'], next: TurnTrace['usage']): TurnTrace['usage'] => ({
  // Choose an entire partition for the greatest cumulative token count.
  // Taking individual maxima could mix different snapshots and double-count.
  ...((next.tokens >= old.tokens && next.tokenBreakdown) ? { tokenBreakdown: next.tokenBreakdown }
    : (old.tokens >= next.tokens && old.tokenBreakdown) ? { tokenBreakdown: old.tokenBreakdown } : {}),
  calls: Math.max(old.calls, next.calls), tokens: Math.max(old.tokens, next.tokens),
  costUsd: Math.max(old.costUsd, next.costUsd), elapsedMs: Math.max(old.elapsedMs, next.elapsedMs),
})
function bounded(trace: TurnTrace): TurnTrace {
  const steps = [...trace.steps]
  let omittedSteps = trace.omittedSteps
  while (steps.length && (steps.length > 64 || bytes({ ...trace, steps, omittedSteps, truncated: true }) > MAX_BYTES)) {
    // Retain the latest milestone/validation/review/checkpoint of each kind even
    // when there are no node transitions left to discard. Repeated older
    // boundaries are next in line; the newest step is always retained.
    const boundary = (step: TraceStep) => step.kind === 'unit' && step.milestoneId ? 'milestone'
      : ['start', 'validation', 'review', 'checkpoint', 'draft', 'prompt', 'settlement'].includes(step.kind) ? step.kind : undefined
    const latest = new Map(steps.flatMap((step, i) => {
      const kind = boundary(step)
      return kind ? [[kind, i] as const] : []
    }))
    const candidates = steps.slice(0, -1)
    let index = candidates.findIndex(step => !boundary(step))
    if (index < 0) index = candidates.findIndex((step, i) => latest.get(boundary(step)!) !== i)
    steps.splice(index >= 0 ? index : steps.length > 2 ? 1 : 0, 1)
    omittedSteps++
  }
  return { ...trace, steps, omittedSteps, truncated: trace.truncated || omittedSteps > 0 }
}
function append(trace: TurnTrace, step: Omit<TraceStep, 'seq'>): TurnTrace {
  const sequence = trace.sequence + 1
  const compact = { ...step, ...(step.details ? { details: step.details.slice() } : {}), ...(step.paths ? { paths: step.paths.slice() } : {}) }
  let truncated = trace.truncated
  while (bytes(compact) > 8192 && (compact.details?.length || compact.paths?.length)) {
    if (compact.details?.length) compact.details.pop()
    else compact.paths?.pop()
    truncated = true
  }
  return bounded({ ...trace, truncated, sequence, steps: [...trace.steps, { ...compact, seq: sequence }] })
}
export function newTrace(id: string, kind: 'start' | 'resume' | 'cancel', usage = emptyUsage): TurnTrace {
  return append({ id, sequence: 0, steps: [], usage, omittedSteps: 0, truncated: false, status: 'active' },
    { kind: 'start', title: kind === 'start' ? 'Turn started' : kind === 'resume' ? 'Turn resumed' : 'Cancellation started' })
}
function reviewDetails(feedback: { summary: string; blockers: readonly string[]; suggestions: readonly string[] }) {
  return [redactAndTruncateDisplayText(feedback.summary), ...feedback.blockers.slice(0, 6).map(x => 'Blocker: ' + redactAndTruncateDisplayText(x)),
    ...feedback.suggestions.slice(0, 6).map(x => 'Suggestion: ' + redactAndTruncateDisplayText(x))]
}
export function projectTrace(trace: TurnTrace, event: TurnEvent): TurnTrace {
  switch (event.type) {
    case 'turn_started': return trace
    case 'node_started': return append(trace, { kind: 'node', node: event.node + (event.lens ? ':' + event.lens : ''),
      title: label(event.node) + (event.lens ? ' · ' + lensLabel(event.lens) : ''), status: 'running' })
    case 'node_completed': {
      const node = event.node + (event.lens ? ':' + event.lens : '')
      const index = trace.steps.map(s => s.node === node && s.status === 'running').lastIndexOf(true)
      const status = event.outcome === 'completed' ? 'completed' : 'error'
      const steps = trace.steps.map((s, i) => i === index ? { ...s, status } as TraceStep : s)
      return append({ ...trace, steps }, { kind: 'node', node, title: label(event.node) + (event.lens ? ' · ' + lensLabel(event.lens) : '') + ' · ' + event.outcome, status })
    }
    case 'unit_dispatched': return append(trace, { kind: 'unit', title: 'Work unit: ' + redactAndTruncateDisplayText(event.unit.title ?? event.unit.objective),
      milestoneId: event.unit.milestone?.id })
    case 'draft_snapshotted': return append(trace, { kind: 'draft', title: 'Staged draft', draftSha: validSha(event.draftSha), paths: paths(event.changedPaths) })
    case 'checkpoint_committed': return append(trace, { kind: 'checkpoint', title: 'Checkpoint committed', commitSha: validSha(event.commitSha), paths: paths(event.changedPaths) })
    case 'validation_completed': return append(trace, { kind: 'validation', title: 'Native validation: ' + (event.needsRepair ? 'Needs repair' : 'Passed'),
      status: event.needsRepair ? 'error' : 'completed', detailCounts: { diagnostics: event.feedback.diagnostics.length }, details: [
        ...event.feedback.diagnostics.slice(0, 12).map(d => (d.path && paths([d.path]).length ? d.path + ': ' : '') + redactAndTruncateDisplayText(d.code) + ' — ' + redactAndTruncateDisplayText(d.message)),
        ...(event.feedback.protectionUnverified ? ['Protected canon verification incomplete.'] : []),
        ...(event.feedback.milestoneReadiness ? ['Milestone readiness: ' + event.feedback.milestoneReadiness.minimum] : []),
      ] })
    case 'review_lens_completed': return append(trace, { kind: 'review', title: 'Editorial ' + lensLabel(event.lens) + ': ' + (event.feedback.carriedForward ? 'Pass retained' : event.feedback.verdict === 'pass' ? 'Pass' : 'Revise'),
      status: event.feedback.verdict === 'pass' ? 'completed' : 'error', details: reviewDetails(event.feedback), detailCounts: { blockers: event.feedback.blockers.length, suggestions: event.feedback.suggestions.length } })
    case 'review_completed': return append(trace, { kind: 'review', title: 'Editorial review: ' + (event.feedback.some(r => r.verdict === 'revise') ? 'Revise' : 'Pass') + ' · Round ' + event.reviewRound,
      details: event.feedback.slice(0, 3).flatMap(reviewDetails).slice(0, 12),
      detailCounts: { blockers: event.feedback.reduce((n, r) => n + r.blockers.length, 0), suggestions: event.feedback.reduce((n, r) => n + r.suggestions.length, 0) } })
    case 'author_prompt_ready': return append(trace, { kind: 'prompt', title: 'Waiting for author: ' + label(event.prompt.kind) })
    case 'usage_updated': return { ...trace, sequence: trace.sequence + 1, usage: maxUsage(trace.usage, event.total) }
    case 'turn_settled': return append(trace, { kind: 'settlement', title: 'Segment settled: ' + event.status })
  }
}
export function interruptedTrace(id: string, inspection: Pick<ThreadInspection, 'status' | 'checkpointId' | 'commitSha' | 'usage'>): TurnTrace {
  return settleTrace({ id, sequence: 0, steps: [], usage: emptyUsage, omittedSteps: 0, truncated: false, status: 'active' }, inspection, true)
}
export function settleTrace(trace: TurnTrace, inspection: Pick<ThreadInspection, 'status' | 'checkpointId' | 'commitSha' | 'usage'>, incompleteAfterCrash = false): TurnTrace {
  const next = trace.steps.at(-1)?.kind === 'settlement' ? trace : append(trace, { kind: 'settlement', title: 'Segment settled: ' + inspection.status })
  // Arbitrary model prose and native diagnostics can contain opaque secrets,
  // which cannot be reliably recognized by a regex. Persist only structured
  // outcomes/counts; live display retains best-effort redacted prose.
  const steps = next.steps.map(step => {
    if (step.kind === 'unit') return { ...step, title: 'Work unit dispatched' }
    if (step.kind !== 'review' && step.kind !== 'validation') return step
    const counts = step.detailCounts
    const details = counts ? [
      ...(counts.blockers !== undefined ? [counts.blockers + ' blocker(s)'] : []),
      ...(counts.suggestions !== undefined ? [counts.suggestions + ' suggestion(s)'] : []),
      ...(counts.diagnostics !== undefined ? [counts.diagnostics + ' diagnostic(s)'] : []),
    ] : []
    return { ...step, details: [...details, 'Detailed feedback is available during live execution; free text is not retained in Trace history.'] }
  })
  return bounded({ ...next, steps, status: inspection.status, checkpointId: inspection.checkpointId ?? undefined,
    commitSha: validSha(inspection.commitSha), usage: maxUsage(trace.usage, inspection.usage),
    ...(incompleteAfterCrash ? { incompleteAfterCrash: true } : {}) })
}
export function readTrace(payload: string | null): TurnTrace | undefined {
  try {
    if (!payload || bytes(payload) > 32768) return
    const parsed = traceSchema.safeParse(JSON.parse(payload)?.trace)
    return parsed.success && bytes(parsed.data) <= MAX_BYTES ? parsed.data : undefined
  } catch { return }
}
