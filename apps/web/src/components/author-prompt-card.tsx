import { useState } from 'react'
import { Star } from 'lucide-react'
import type { AuthorPrompt, QuestionSetPrompt, QuestionAnswer, ResumeTurnInput, ThreadInspection, TurnBudget } from '@noveltea/engine'
import { budgetLimits as limits, isBudgetIncrease } from '../lib/budget-increase'
import { Button } from './ui/button'
import { Card, CardContent } from './ui/card'
import { RadioGroup, RadioGroupItem } from './ui/radio-group'
import { Checkbox } from './ui/checkbox'
import { Textarea } from './ui/textarea'
import { Input } from './ui/input'
import { Badge } from './ui/badge'
import { Alert } from './ui/alert'

export type ResumeResponse = NonNullable<ResumeTurnInput['response']>
export type StagedDiff = { checkpointId: string; commitSha: string; draftSha: string }
type PromptInspection = Pick<ThreadInspection, 'checkpointId' | 'commitSha' | 'draftSha' | 'usage' | 'budget' | 'pendingAuthorPrompt'>
type Submit = (response: ResumeResponse) => void

function QuestionSet({ prompt, submit, disabled }: { prompt: QuestionSetPrompt; submit: Submit; disabled: boolean }) {
  const [answers, setAnswers] = useState<Record<string, QuestionAnswer>>({})
  const [remaining, setRemaining] = useState(false)
  const [foundation, setFoundation] = useState(false)
  const validAnswer = (id: string) => {
    const answer = Object.hasOwn(answers, id) ? answers[id] : undefined
    return answer && (answer.kind !== 'free_text' || answer.text.trim()) ? answer : undefined
  }
  const complete = prompt.questions.every(q => validAnswer(q.id) || (remaining && q.allowDelegation))
  const canDelegate = prompt.allowDelegateRemaining && prompt.questions.some(q => q.allowDelegation && !validAnswer(q.id))
  const change = (answer: QuestionAnswer) => setAnswers(previous => ({ ...previous, [answer.questionId]: answer }))
  return <form className="grid min-w-0 gap-3" onSubmit={e => {
    e.preventDefault()
    if (complete && !disabled) submit({ kind: 'question_set', answers: prompt.questions.flatMap(q => {
      const answer = validAnswer(q.id)
      return answer ? [answer] : []
    }), delegateRemaining: remaining && canDelegate, delegateFoundationApproval: foundation })
  }}>
    <h3 className="font-semibold">Question set</h3><p>{prompt.summary}</p>
    <p className="muted">Answer each question or delegate where permitted. Recommendations are suggestions.</p>
    {prompt.questions.map(q => {
      const answer = Object.hasOwn(answers, q.id) ? answers[q.id] : undefined
      return <div key={q.id} className="grid min-w-0 gap-2 border-t pt-3">
        <h4 className="font-medium">{q.prompt}</h4>
        <RadioGroup aria-label={q.prompt} disabled={disabled} value={answer?.kind === 'option' ? 'option:' + answer.optionId : answer?.kind === 'delegate' ? 'delegate' : ''}
          onValueChange={value => {
            if (value === 'delegate') change({ kind: 'delegate', questionId: q.id })
            else if (typeof value === 'string' && value.startsWith('option:')) change({ kind: 'option', questionId: q.id, optionId: value.slice(7) })
          }}>
          {q.options.map(option => <label className="flex items-start gap-2" key={option.id}>
            <RadioGroupItem value={'option:' + option.id} aria-label={option.label} className="mt-0.5" />
            <span>{option.label} {q.recommendedOptionId === option.id && <Badge variant="secondary"><Star size={13} /> Recommended</Badge>}
              {option.description && <small className="block text-muted-foreground">{option.description}</small>}</span>
          </label>)}
          {q.allowDelegation && <label className="flex items-center gap-2"><RadioGroupItem value="delegate" aria-label="Decide for me" />Decide for me</label>}
        </RadioGroup>
        {q.recommendation && <p className="text-muted-foreground">{q.recommendation}</p>}
        {q.allowFreeText && <label className="grid gap-1">Your answer
          <Textarea aria-label={q.prompt + ' — your answer'} disabled={disabled} value={answer?.kind === 'free_text' ? answer.text : ''}
            onChange={e => change({ kind: 'free_text', questionId: q.id, text: e.target.value })} />
        </label>}
      </div>
    })}
    {prompt.allowDelegateRemaining && <label className="flex items-center gap-2"><Checkbox aria-label="Delegate remaining questions" checked={remaining && canDelegate}
      disabled={disabled || !canDelegate} onCheckedChange={setRemaining} />Delegate remaining questions</label>}
    <label className="flex items-center gap-2"><Checkbox aria-label="Delegate Foundation approval" checked={foundation} disabled={disabled}
      onCheckedChange={setFoundation} />Delegate Foundation approval</label>
    <Button type="submit" disabled={disabled || !complete}>Submit answers</Button>
  </form>
}

function DraftDecision({ prompt, submit, disabled }: { prompt: Exclude<AuthorPrompt, QuestionSetPrompt>; submit: Submit; disabled: boolean }) {
  const [accepted, setAccepted] = useState<string[]>([])
  const [feedback, setFeedback] = useState('')
  const staged = { draftSha: prompt.draftSha }
  const text = feedback.trim()
  const titles = { foundation_approval: 'Foundation approval', protected_canon_approval: 'Protected canon approval',
    validation_escalation: 'Validation escalation', editorial_escalation: 'Editorial escalation' }
  return <div className="grid min-w-0 gap-3">
    <h3 className="font-semibold">{titles[prompt.kind]}</h3><p>{prompt.summary}</p>
    {prompt.kind === 'foundation_approval' && <>
      <strong>{prompt.foundationTitle}</strong><p className="muted">{prompt.foundationPath}</p>
      {prompt.direction?.map(field => <p key={field.label}><strong>{field.label}:</strong> {field.value}</p>)}
      <p>Approve as-is, or select agent proposals to protect as canon.</p>
      {prompt.decisions.map(decision => <div key={decision.id} className="grid gap-2 border-t pt-3">
        <label className="flex items-start gap-2">{decision.origin === 'agent' && decision.authority === 'delegated' &&
          <Checkbox aria-label={decision.statement} disabled={disabled} checked={accepted.includes(decision.id)}
            onCheckedChange={checked => setAccepted(prev => checked ? [...prev, decision.id] : prev.filter(id => id !== decision.id))} />}
          <span>{decision.statement}<small className="muted block">Origin: {decision.origin} · Authority: {decision.authority}</small></span></label>
      </div>)}
    </>}
    {prompt.kind === 'protected_canon_approval' && <>
      <Alert>Explicit approval is required for these changes to Protected canon.</Alert>
      {prompt.findings.map((finding, i) => <div className="grid gap-2 border-t pt-3" key={i}>
        <strong>{finding.message}</strong><p>{finding.code} · {finding.severity} · {finding.recordId} / {finding.decisionId}</p>
        <p>Before: {finding.before.statement}</p><p>After: {finding.after?.statement ?? 'Removed'}</p>
        <details><summary>Native finding details</summary><pre className="whitespace-pre-wrap break-all">{JSON.stringify(finding, null, 2)}</pre></details>
      </div>)}
      {prompt.requiresValidation && <p>Further validation is required after approval.</p>}
    </>}
    {prompt.kind === 'validation_escalation' && <>
      {prompt.protectionUnverified && <Alert variant="destructive">Protected canon could not be verified.</Alert>}
      {prompt.diagnostics.map((d, i) => <p key={i}>{d.code}: {d.message}{d.path && ' (' + d.path + ')'}</p>)}
      {prompt.milestoneReadiness && <details open><summary>Milestone readiness: {prompt.milestoneReadiness.minimum}</summary>
        <pre className="whitespace-pre-wrap break-all">{JSON.stringify(prompt.milestoneReadiness, null, 2)}</pre></details>}
      {!prompt.canAccept && <Alert variant="destructive">This draft cannot be accepted.</Alert>}
    </>}
    {prompt.kind === 'editorial_escalation' && prompt.blockers.map((blocker, i) => <p key={i}>{blocker}</p>)}
    <label className="grid gap-1">Feedback<Textarea value={feedback} onChange={e => setFeedback(e.target.value)} disabled={disabled}
      placeholder="Explain revisions or rejection…" /></label>
    <div className="actions">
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
    <p>Usage: {inspection.usage.calls} calls · {inspection.usage.tokens} tokens · ${inspection.usage.costUsd.toFixed(4)} · {inspection.usage.elapsedMs} ms</p>
    {limit && <Alert>Reached limit: {limits[limit][1]}. Enter a higher total limit to continue.</Alert>}
    {limit && Object.values(limits).map(([key, label, usageKey]) => <label className="grid gap-1" key={key}>{label}
      <small className="muted">Spent {inspection.usage[usageKey]} · Limit {inspection.budget[key] ?? 'Unlimited'}</small>
      <Input type="number" step={key === 'maxCostUsd' ? 'any' : '1'} disabled={disabled} value={values[key] ?? ''}
        onChange={e => setValues(prev => ({ ...prev, [key]: e.target.value }))} placeholder="New total limit" /></label>)}
    <Button type="submit" disabled={disabled || !valid}>Resume Turn</Button>
  </form>
}

export function AuthorPromptCard({ inspection, disabled, submit, openDiff }: { inspection: PromptInspection; disabled: boolean; submit: Submit; openDiff?: (diff: StagedDiff) => void }) {
  const prompt = inspection.pendingAuthorPrompt
  if (!prompt || !inspection.checkpointId) return null
  return <Card role="region" aria-label="Author interaction" className="min-w-0 break-words"><CardContent className="grid gap-3">
    {'draftSha' in prompt && openDiff && <Button variant="ghost" size="sm" onClick={() => openDiff({ checkpointId: inspection.checkpointId!, commitSha: inspection.commitSha, draftSha: prompt.draftSha })}>
      Inspect staged diff · {inspection.commitSha.slice(0, 8)}…{prompt.draftSha.slice(0, 8)}</Button>}
    {prompt.kind === 'question_set' ? <QuestionSet prompt={prompt} submit={submit} disabled={disabled} /> :
      prompt.kind === 'turn_pause' ? <PauseCard inspection={inspection} submit={submit} disabled={disabled} /> :
      <DraftDecision prompt={prompt} submit={submit} disabled={disabled} />}
  </CardContent></Card>
}
