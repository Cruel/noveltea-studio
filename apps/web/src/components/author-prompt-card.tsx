import { UsageSummary } from './usage-summary'
import { useId, useState } from 'react'
import { Check, ChevronRight, GitCompare, Star } from 'lucide-react'
import { Radio } from '@base-ui/react/radio'
import { Checkbox as CheckboxPrimitive } from '@base-ui/react/checkbox'
import { Button as ButtonPrimitive } from '@base-ui/react/button'
import type { AuthorPrompt, QuestionSetPrompt, QuestionAnswer, ResumeTurnInput, ThreadInspection, TurnBudget } from '@noveltea/engine'
import { budgetLimits as limits, isBudgetIncrease } from '../lib/budget-increase'
import { Button } from './ui/button'
import { Card, CardContent } from './ui/card'
import { RadioGroup } from './ui/radio-group'
import { Checkbox } from './ui/checkbox'
import { Textarea } from './ui/textarea'
import { Input } from './ui/input'
import { Badge } from './ui/badge'
import { Alert } from './ui/alert'
import { SafeMarkdown } from './safe-markdown'

export type ResumeResponse = NonNullable<ResumeTurnInput['response']>
export type StagedDiff = { checkpointId: string; commitSha: string; draftSha: string }
type PromptInspection = Pick<ThreadInspection, 'checkpointId' | 'commitSha' | 'draftSha' | 'usage' | 'budget' | 'pendingAuthorPrompt'>
type Submit = (response: ResumeResponse) => void

// The entire choice is the focusable Radio/Checkbox, not an extra click
// handler on a wrapper. Base UI retains keyboard and disabled semantics.
const choiceClass = 'group/choice flex min-w-0 cursor-pointer items-start gap-2.5 rounded-lg border border-border p-2.5 text-left outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring data-checked:border-primary data-checked:bg-primary/5 data-disabled:cursor-not-allowed data-disabled:opacity-60 motion-reduce:transition-none'
const radioMark = <span aria-hidden="true" className="mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border border-input group-data-checked/choice:border-primary group-data-checked/choice:bg-primary"><Radio.Indicator className="size-1.5 rounded-full bg-primary-foreground" /></span>

type ProtectedFinding = Extract<AuthorPrompt, { kind: 'protected_canon_approval' }>['findings'][number]

function ProtectedFindingCard({ finding }: { finding: ProtectedFinding }) {
  const [expanded, setExpanded] = useState(false)
  const detailsId = useId()
  return <div className="min-w-0 rounded-lg border border-border">
    <ButtonPrimitive render={<div />} nativeButton={false} aria-expanded={expanded} aria-controls={detailsId}
      onClick={() => setExpanded(value => !value)} className="flex w-full min-w-0 cursor-pointer items-start gap-2 rounded-lg p-2.5 text-left outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring">
      <div className="min-w-0 flex-1">
        <SafeMarkdown>{finding.message}</SafeMarkdown>
        <p className="text-xs text-muted-foreground break-all">{finding.code} · {finding.severity} · {finding.recordId} / {finding.decisionId}</p>
        <SafeMarkdown>{'Before: ' + finding.before.statement}</SafeMarkdown>
        <SafeMarkdown>{'After: ' + (finding.after?.statement ?? 'Removed')}</SafeMarkdown>
        <span className="text-xs text-muted-foreground">Native finding details</span>
      </div>
      <ChevronRight aria-hidden="true" className={'mt-1 size-4 shrink-0 transition-transform motion-reduce:transition-none ' + (expanded ? 'rotate-90' : '')} />
    </ButtonPrimitive>
    <div id={detailsId} hidden={!expanded} className="border-t p-2.5">
      <pre className="whitespace-pre-wrap break-all text-xs">{JSON.stringify(finding, null, 2)}</pre>
    </div>
  </div>
}

function QuestionSet({ prompt, submit, disabled }: { prompt: QuestionSetPrompt; submit: Submit; disabled: boolean }) {
  const [answers, setAnswers] = useState<Record<string, QuestionAnswer>>({})
  const [remaining, setRemaining] = useState(false)
  const [foundation, setFoundation] = useState(false)
  const validAnswer = (id: string) => {
    const answer = Object.hasOwn(answers, id) ? answers[id] : undefined
    return answer && (answer.kind !== 'free_text' || answer.text.trim()) ? answer : undefined
  }
  const promptId = useId()
  const unanswered = prompt.questions.filter(q => !validAnswer(q.id))
  const canDelegate = prompt.allowDelegateRemaining && unanswered.length > 0 && unanswered.every(q => q.allowDelegation)
  const change = (answer: QuestionAnswer) => {
    const blank = answer.kind === 'free_text' && !answer.text.trim()
    if ((blank && !prompt.questions.find(q => q.id === answer.questionId)?.allowDelegation) ||
      (!blank && unanswered.every(q => q.id === answer.questionId))) setRemaining(false)
    setAnswers(previous => ({ ...previous, [answer.questionId]: answer }))
  }
  const clear = (id: string) => {
    if (!prompt.questions.find(q => q.id === id)?.allowDelegation) setRemaining(false)
    setAnswers(previous => Object.fromEntries(Object.entries(previous).filter(([key]) => key !== id)))
  }
  return <form className="grid min-w-0 gap-3" onSubmit={e => {
    e.preventDefault()
    if (!disabled) submit({ kind: 'question_set', answers: prompt.questions.flatMap(q => {
      const answer = validAnswer(q.id)
      return answer ? [answer] : []
    }), delegateRemaining: remaining && canDelegate, delegateFoundationApproval: foundation })
  }}>
    <h3 className="font-semibold">Question set</h3>{prompt.summary && <SafeMarkdown>{prompt.summary}</SafeMarkdown>}
    <p className="text-muted-foreground text-[12px]">Answer any questions, leave others skipped, or explicitly delegate where permitted. Recommendations are suggestions.</p>
    {prompt.questions.map((q, index) => {
      const answer = Object.hasOwn(answers, q.id) ? answers[q.id] : undefined
      const questionLabel = promptId + "-question-" + index
      const textLabel = questionLabel + "-text"
      return <div key={q.id} className="grid min-w-0 gap-2 border-t pt-3">
        <div id={questionLabel}><SafeMarkdown>{q.prompt}</SafeMarkdown></div>
        <RadioGroup aria-labelledby={questionLabel} disabled={disabled} value={answer?.kind === 'option' ? 'option:' + answer.optionId : answer?.kind === 'delegate' ? 'delegate' : ''}
          onValueChange={value => {
            if (value === 'delegate') change({ kind: 'delegate', questionId: q.id })
            else if (typeof value === 'string' && value.startsWith('option:')) change({ kind: 'option', questionId: q.id, optionId: value.slice(7) })
          }}>
          {q.options.map((option, optionIndex) => <Radio.Root render={<div />} className={choiceClass} key={option.id}
            value={'option:' + option.id} aria-label={option.label} aria-describedby={[
              option.description ? questionLabel + "-option-" + optionIndex : '',
              q.recommendedOptionId === option.id ? questionLabel + "-recommended-" + optionIndex : '',
            ].filter(Boolean).join(' ') || undefined}>
            {radioMark}
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5"><span className="font-medium">{option.label}</span>
                {q.recommendedOptionId === option.id && <Badge id={questionLabel + "-recommended-" + optionIndex} variant="secondary"><Star size={13} aria-hidden="true" /> Recommended</Badge>}
              </div>
              {option.description && <div id={questionLabel + "-option-" + optionIndex}><SafeMarkdown className="text-muted-foreground text-xs">{option.description}</SafeMarkdown></div>}
            </div>
          </Radio.Root>)}
          {q.allowDelegation && <Radio.Root render={<div />} className={choiceClass} value="delegate" aria-label="Decide for me">{radioMark}<span>Decide for me</span></Radio.Root>}
        </RadioGroup>
        {q.recommendation && <SafeMarkdown className="text-muted-foreground">{q.recommendation}</SafeMarkdown>}
        {q.allowFreeText && <label className="grid gap-1"><span id={textLabel}>Your answer</span>
          <Textarea aria-labelledby={questionLabel + " " + textLabel} disabled={disabled} value={answer?.kind === 'free_text' ? answer.text : ''}
            onChange={e => change({ kind: 'free_text', questionId: q.id, text: e.target.value })} />
        </label>}
        {answer && <Button type="button" variant="ghost" size="sm" className="justify-self-start" disabled={disabled}
          aria-label={'Clear answer: ' + q.prompt} onClick={() => clear(q.id)}>Clear answer</Button>}
      </div>
    })}
    {prompt.allowDelegateRemaining && <label className="flex items-center gap-2"><Checkbox aria-label="Delegate remaining questions" checked={remaining && canDelegate}
      disabled={disabled || !canDelegate} onCheckedChange={setRemaining} />Delegate remaining questions</label>}
    {prompt.allowDelegateRemaining && unanswered.some(q => q.allowDelegation) && !canDelegate &&
      <p className="text-muted-foreground text-[12px]">Some unanswered questions do not allow delegation. Answer them first to delegate all remaining questions.</p>}
    {unanswered.length > 0 && <p className="text-muted-foreground text-[12px]" role="status">{unanswered.length} unanswered {unanswered.length === 1 ? 'question' : 'questions'} will be {remaining && canDelegate ? 'delegated to Studio' : 'skipped'}.</p>}
    <label className="flex items-center gap-2"><Checkbox aria-label="Delegate Foundation approval" checked={foundation} disabled={disabled}
      onCheckedChange={setFoundation} />Delegate Foundation approval</label>
    <p className="text-muted-foreground text-[12px]">Foundation approval delegation does not authorize changes to Protected canon.</p>
    <Button type="submit" disabled={disabled}>Submit answers</Button>
  </form>
}

function DraftDecision({ prompt, submit, disabled }: { prompt: Exclude<AuthorPrompt, QuestionSetPrompt>; submit: Submit; disabled: boolean }) {
  const decisionId = useId()
  const [accepted, setAccepted] = useState<string[]>([])
  const [feedback, setFeedback] = useState('')
  const staged = { draftSha: prompt.draftSha }
  const text = feedback.trim()
  const titles = { foundation_approval: 'Foundation approval', protected_canon_approval: 'Protected canon approval',
    validation_escalation: 'Validation escalation', editorial_escalation: 'Editorial escalation' }
  return <div className="grid min-w-0 gap-3">
    <h3 className="font-semibold">{titles[prompt.kind]}</h3><SafeMarkdown>{prompt.summary}</SafeMarkdown>
    {prompt.kind === 'foundation_approval' && <>
      <strong>{prompt.foundationTitle}</strong><p className="text-muted-foreground text-[12px]">{prompt.foundationPath}</p>
      {prompt.direction?.map(field => <div key={field.label}><strong>{field.label}:</strong><SafeMarkdown>{field.value}</SafeMarkdown></div>)}
      <p>Approve as-is, or select agent proposals to protect as canon.</p>
      {prompt.decisions.map((decision, index) => {
        const statementId = decisionId + "-statement-" + index
        const content = <div className="min-w-0 flex-1"><div id={statementId}><SafeMarkdown>{decision.statement}</SafeMarkdown></div>
          <small id={statementId + "-authority"} className="text-muted-foreground text-[12px] block">Origin: {decision.origin} · Authority: {decision.authority}</small></div>
        return decision.origin === 'agent' && decision.authority === 'delegated'
          ? <CheckboxPrimitive.Root render={<div />} className={choiceClass} key={decision.id} aria-labelledby={statementId} aria-describedby={statementId + "-authority"}
              disabled={disabled} checked={accepted.includes(decision.id)}
              onCheckedChange={checked => setAccepted(prev => checked ? [...prev, decision.id] : prev.filter(id => id !== decision.id))}>
              <span aria-hidden="true" className="mt-0.5 grid size-4 shrink-0 place-items-center rounded border border-input group-data-checked/choice:border-primary group-data-checked/choice:bg-primary">
                <CheckboxPrimitive.Indicator><Check className="size-3.5 text-primary-foreground" /></CheckboxPrimitive.Indicator>
              </span>
              {content}
            </CheckboxPrimitive.Root>
          : <div className="min-w-0 rounded-lg border border-border bg-muted/30 p-2.5" key={decision.id}>{content}</div>
      })}
    </>}
    {prompt.kind === 'protected_canon_approval' && <>
      <Alert>Explicit approval is required for these changes to Protected canon.</Alert>
      {prompt.findings.map((finding, i) => <ProtectedFindingCard finding={finding} key={i} />)}
      {prompt.requiresValidation && <p>Further validation is required after approval.</p>}
    </>}
    {prompt.kind === 'validation_escalation' && <>
      {prompt.protectionUnverified && <Alert variant="destructive">Protected canon could not be verified.</Alert>}
      {prompt.diagnostics.map((d, i) => <SafeMarkdown key={i}>{d.code + ": " + d.message + (d.path ? " (" + d.path + ")" : "")}</SafeMarkdown>)}
      {prompt.milestoneReadiness && <details open><summary>Milestone readiness: {prompt.milestoneReadiness.minimum}</summary>
        <pre className="whitespace-pre-wrap break-all">{JSON.stringify(prompt.milestoneReadiness, null, 2)}</pre></details>}
      {!prompt.canAccept && <Alert variant="destructive">This draft cannot be accepted.</Alert>}
    </>}
    {prompt.kind === 'editorial_escalation' && prompt.blockers.map((blocker, i) => <SafeMarkdown key={i}>{blocker}</SafeMarkdown>)}
    <label className="grid gap-1">Feedback<Textarea value={feedback} onChange={e => setFeedback(e.target.value)} disabled={disabled}
      placeholder="Explain revisions or rejection…" /></label>
    <div className="flex items-center gap-1 flex-wrap">
      {prompt.kind === 'foundation_approval' && <>
        <Button disabled={disabled} onClick={() => submit({ kind: prompt.kind, decision: 'approve', acceptedDecisionIds: accepted, ...(text ? { note: text } : {}) })}>{accepted.length ? 'Approve selected decisions' : 'Approve as-is'}</Button>
        <Button variant="secondary" disabled={disabled || !text} onClick={() => submit({ kind: prompt.kind, decision: 'revise', feedback: text })}>Request revisions</Button>
        <Button variant="destructive" disabled={disabled || !text} onClick={() => submit({ kind: prompt.kind, decision: 'reject', feedback: text })}>Reject</Button>
      </>}
      {prompt.kind === 'protected_canon_approval' && <>
        <Button disabled={disabled} onClick={() => submit({ kind: prompt.kind, ...staged, decision: 'approve', ...(text ? { note: text } : {}) })}>Approve Protected canon changes</Button>
        <Button variant="secondary" disabled={disabled || !text} onClick={() => submit({ kind: prompt.kind, ...staged, decision: 'revise', feedback: text })}>Request revisions</Button>
        <Button variant="destructive" disabled={disabled || !text} onClick={() => submit({ kind: prompt.kind, ...staged, decision: 'reject', feedback: text })}>Reject</Button>
      </>}
      {prompt.kind === 'validation_escalation' && <>
        {prompt.canAccept && <Button disabled={disabled} onClick={() => submit({ kind: prompt.kind, ...staged, decision: 'accept', ...(text ? { note: text } : {}) })}>Accept draft</Button>}
        <Button variant="secondary" disabled={disabled || !text} onClick={() => submit({ kind: prompt.kind, ...staged, decision: 'revise', feedback: text })}>Request revisions</Button>
        <Button variant="destructive" disabled={disabled || !text} onClick={() => submit({ kind: prompt.kind, ...staged, decision: 'discard', feedback: text })}>Discard draft</Button>
      </>}
      {prompt.kind === 'editorial_escalation' && <>
        <Button disabled={disabled} onClick={() => submit({ kind: prompt.kind, ...staged, decision: 'accept', ...(text ? { note: text } : {}) })}>Accept draft</Button>
        <Button variant="secondary" disabled={disabled || !text} onClick={() => submit({ kind: prompt.kind, ...staged, decision: 'steer', feedback: text })}>Steer revisions</Button>
        <Button variant="destructive" disabled={disabled} onClick={() => submit({ kind: prompt.kind, ...staged, decision: 'discard', ...(text ? { feedback: text } : {}) })}>Discard draft</Button>
      </>}
    </div>
  </div>
}

function PauseCard({ inspection, submit, disabled }: { inspection: PromptInspection; submit: Submit; disabled: boolean }) {
  const prompt = inspection.pendingAuthorPrompt
  const limit = prompt?.kind === 'turn_pause' && prompt.reason === 'budget' ? prompt.limit : undefined
  const [values, setValues] = useState<Partial<Record<keyof TurnBudget, string>>>({})
  const budget: TurnBudget = {}
  for (const [key] of Object.values(limits)) {
    const raw = values[key]
    if (raw === undefined || raw === '') continue
    budget[key] = Number(raw)
  }
  const valid = !limit || isBudgetIncrease(inspection, budget, limit)
  return <form className="grid min-w-0 gap-3" onSubmit={e => { e.preventDefault(); if (valid && !disabled) submit({ kind: 'continue', ...(Object.keys(budget).length ? { budget } : {}) }) }}>
    <h3 className="font-semibold">{limit ? 'Budget pause' : 'Turn pause'}</h3>
    {!limit && <p>Paused at a safe boundary</p>}
    <p>Committed progress: <code>{inspection.commitSha}</code></p>
    {inspection.draftSha && <p>Staged draft preserved: <code>{inspection.draftSha}</code></p>}
    <p>Usage: <UsageSummary usage={inspection.usage} elapsed /></p>
    {limit && <Alert>Reached limit: {limits[limit][1]}. Enter a higher total limit to continue.</Alert>}
    {limit && Object.values(limits).map(([key, label, usageKey]) => <label className="grid gap-1" key={key}>{label}
      <small className="text-muted-foreground text-[12px]">Spent {inspection.usage[usageKey]} · Limit {inspection.budget[key] ?? 'Unlimited'}</small>
      <Input type="number" step={key === 'maxCostUsd' ? 'any' : '1'} disabled={disabled} value={values[key] ?? ''}
        onChange={e => setValues(prev => ({ ...prev, [key]: e.target.value }))} placeholder="New total limit" /></label>)}
    <Button type="submit" disabled={disabled || !valid}>Resume Turn</Button>
  </form>
}

export function AuthorPromptCard({ inspection, disabled, submit, openDiff }: { inspection: PromptInspection; disabled: boolean; submit: Submit; openDiff?: (diff: StagedDiff) => void }) {
  const prompt = inspection.pendingAuthorPrompt
  if (!prompt || !inspection.checkpointId) return null
  return <Card role="region" aria-label="Author interaction" size="sm" className="min-w-0 break-words"><CardContent className="grid gap-3">
    {'draftSha' in prompt && openDiff && <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-2">
      <span className="text-xs font-medium text-muted-foreground">Staged draft</span>
      <Button type="button" variant="outline" size="xs" onClick={() => openDiff({ checkpointId: inspection.checkpointId!, commitSha: inspection.commitSha, draftSha: prompt.draftSha })}>
        <GitCompare aria-hidden="true" />Inspect staged diff · {inspection.commitSha.slice(0, 8)}…{prompt.draftSha.slice(0, 8)}
      </Button>
    </div>}
    {prompt.kind === 'question_set' ? <QuestionSet prompt={prompt} submit={submit} disabled={disabled} /> :
      prompt.kind === 'turn_pause' ? <PauseCard inspection={inspection} submit={submit} disabled={disabled} /> :
      <DraftDecision prompt={prompt} submit={submit} disabled={disabled} />}
  </CardContent></Card>
}
