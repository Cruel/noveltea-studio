import { useState } from 'react'
import { Star } from 'lucide-react'
import type { AuthorPrompt, QuestionSetPrompt, QuestionAnswer, ResumeTurnInput, ThreadInspection, TurnBudget, BudgetLimit } from '@noveltea/engine'
import { Button } from './ui/button'

export type ResumeResponse = NonNullable<ResumeTurnInput['response']>
export type StagedDiff = { checkpointId: string; commitSha: string; draftSha: string }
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
  return <form onSubmit={e => {
    e.preventDefault()
    if (complete && !disabled) submit({ kind: 'question_set', answers: prompt.questions.flatMap(q => {
      const answer = validAnswer(q.id)
      return answer ? [answer] : []
    }), delegateRemaining: remaining && canDelegate, delegateFoundationApproval: foundation })
  }}>
    <h3>Question set</h3><p>{prompt.summary}</p>
    <p className="muted">Answer each question or delegate where permitted. Recommendations are suggestions.</p>
    {prompt.questions.map(q => {
      const answer = Object.hasOwn(answers, q.id) ? answers[q.id] : undefined
      return <fieldset key={q.id} disabled={disabled}>
        <legend>{q.prompt}</legend>
        {q.options.map(option => <label className="prompt-option" key={option.id}>
          <input type="radio" name={q.id} checked={answer?.kind === 'option' && answer.optionId === option.id}
            onChange={() => change({ kind: 'option', questionId: q.id, optionId: option.id })} />
          <span>{option.label} {q.recommendedOptionId === option.id && <span className="recommended"><Star size={13} /> Recommended</span>}
            {option.description && <small className="muted block">{option.description}</small>}</span>
        </label>)}
        {q.recommendation && <p className="muted">{q.recommendation}</p>}
        {q.allowFreeText && <label> Your answer
          <textarea aria-label={q.prompt + ' — your answer'} value={answer?.kind === 'free_text' ? answer.text : ''}
            onChange={e => change({ kind: 'free_text', questionId: q.id, text: e.target.value })} />
        </label>}
        {q.allowDelegation && <label className="prompt-option"><input type="radio" name={q.id} checked={answer?.kind === 'delegate'}
          onChange={() => change({ kind: 'delegate', questionId: q.id })} />Decide for me</label>}
      </fieldset>
    })}
    {prompt.allowDelegateRemaining && <label className="prompt-option"><input type="checkbox" checked={remaining && canDelegate}
      disabled={disabled || !canDelegate} onChange={e => setRemaining(e.target.checked)} />Delegate remaining questions</label>}
    <label className="prompt-option"><input type="checkbox" checked={foundation} disabled={disabled}
      onChange={e => setFoundation(e.target.checked)} />Delegate Foundation approval</label>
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
  return <div className="prompt-fields">
    <h3>{titles[prompt.kind]}</h3><p>{prompt.summary}</p>
    {prompt.kind === 'foundation_approval' && <>
      <strong>{prompt.foundationTitle}</strong><p className="muted">{prompt.foundationPath}</p>
      {prompt.direction?.map(field => <p key={field.label}><strong>{field.label}:</strong> {field.value}</p>)}
      <p>Approve as-is, or select agent proposals to protect as canon.</p>
      {prompt.decisions.map(decision => <div key={decision.id} className="decision">
        <label className="prompt-option">{decision.origin === 'agent' && decision.authority === 'delegated' &&
          <input type="checkbox" disabled={disabled} checked={accepted.includes(decision.id)}
            onChange={e => setAccepted(prev => e.target.checked ? [...prev, decision.id] : prev.filter(id => id !== decision.id))} />}
          <span>{decision.statement}<small className="muted block">Origin: {decision.origin} · Authority: {decision.authority}</small></span></label>
      </div>)}
    </>}
    {prompt.kind === 'protected_canon_approval' && <>
      <p>Explicit approval is required for these changes to Protected canon.</p>
      {prompt.findings.map((finding, i) => <div className="decision" key={i}>
        <strong>{finding.message}</strong><p>{finding.code} · {finding.severity} · {finding.recordId} / {finding.decisionId}</p>
        <p>Before: {finding.before.statement}</p><p>After: {finding.after?.statement ?? 'Removed'}</p>
        <details><summary>Native finding details</summary><pre>{JSON.stringify(finding, null, 2)}</pre></details>
      </div>)}
      {prompt.requiresValidation && <p>Further validation is required after approval.</p>}
    </>}
    {prompt.kind === 'validation_escalation' && <>
      {prompt.protectionUnverified && <p>Protected canon could not be verified.</p>}
      {prompt.diagnostics.map((d, i) => <p key={i}>{d.code}: {d.message}{d.path && ' (' + d.path + ')'}</p>)}
      {prompt.milestoneReadiness && <details open><summary>Milestone readiness: {prompt.milestoneReadiness.minimum}</summary>
        <pre>{JSON.stringify(prompt.milestoneReadiness, null, 2)}</pre></details>}
      {!prompt.canAccept && <p>This draft cannot be accepted.</p>}
    </>}
    {prompt.kind === 'editorial_escalation' && prompt.blockers.map((blocker, i) => <p key={i}>{blocker}</p>)}
    <label>Feedback<textarea value={feedback} onChange={e => setFeedback(e.target.value)} disabled={disabled}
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

const limits = {
  wall_time: ['maxWallTimeMs', 'Wall time (milliseconds)', 'elapsedMs'],
  model_calls: ['maxModelCalls', 'Model calls', 'calls'],
  tokens: ['maxTokens', 'Tokens', 'tokens'],
  cost: ['maxCostUsd', 'Cost (USD)', 'costUsd'],
} as const satisfies Record<BudgetLimit, readonly [keyof TurnBudget, string, keyof ThreadInspection['usage']]>

function PauseCard({ inspection, submit, disabled }: { inspection: ThreadInspection; submit: Submit; disabled: boolean }) {
  const prompt = inspection.pendingAuthorPrompt
  const limit = prompt?.kind === 'turn_pause' && prompt.reason === 'budget' ? prompt.limit : undefined
  const [values, setValues] = useState<Partial<Record<keyof TurnBudget, string>>>({})
  const budget: TurnBudget = {}
  let valid = true
  for (const [key, , usageKey] of Object.values(limits)) {
    const raw = values[key]
    if (raw === undefined || raw === '') continue
    const value = Number(raw)
    if (!Number.isFinite(value) || (key !== 'maxCostUsd' && !Number.isSafeInteger(value)) ||
        value <= Math.max(inspection.usage[usageKey], inspection.budget[key] ?? 0)) valid = false
    else budget[key] = value
  }
  if (limit && budget[limits[limit][0]] === undefined) valid = false
  return <form onSubmit={e => { e.preventDefault(); if (valid && !disabled) submit({ kind: 'continue', ...(Object.keys(budget).length ? { budget } : {}) }) }}>
    <h3>{limit ? 'Budget pause' : 'Turn pause'}</h3>
    <p>Committed progress: <code>{inspection.commitSha}</code></p>
    <p>Usage: {inspection.usage.calls} calls · {inspection.usage.tokens} tokens · ${inspection.usage.costUsd.toFixed(4)} · {inspection.usage.elapsedMs} ms</p>
    {limit && <p>Reached limit: {limits[limit][1]}. Enter a higher total limit to continue.</p>}
    {limit && Object.values(limits).map(([key, label, usageKey]) => <label key={key}>{label}
      <small className="muted">Spent {inspection.usage[usageKey]} · Limit {inspection.budget[key] ?? 'Unlimited'}</small>
      <input type="number" step={key === 'maxCostUsd' ? 'any' : '1'} disabled={disabled} value={values[key] ?? ''}
        onChange={e => setValues(prev => ({ ...prev, [key]: e.target.value }))} placeholder="New total limit" /></label>)}
    <Button type="submit" disabled={disabled || !valid}>Resume Turn</Button>
  </form>
}

export function AuthorPromptCard({ inspection, disabled, submit, openDiff }: { inspection: ThreadInspection; disabled: boolean; submit: Submit; openDiff?: (diff: StagedDiff) => void }) {
  const prompt = inspection.pendingAuthorPrompt
  if (!prompt || !inspection.checkpointId) return null
  return <section className="author-card" aria-label="Author interaction">
    {'draftSha' in prompt && openDiff && <Button variant="ghost" size="sm" onClick={() => openDiff({ checkpointId: inspection.checkpointId!, commitSha: inspection.commitSha, draftSha: prompt.draftSha })}>
      Inspect staged diff · {inspection.commitSha.slice(0, 8)}…{prompt.draftSha.slice(0, 8)}</Button>}
    {prompt.kind === 'question_set' ? <QuestionSet prompt={prompt} submit={submit} disabled={disabled} /> :
      prompt.kind === 'turn_pause' ? <PauseCard inspection={inspection} submit={submit} disabled={disabled} /> :
      <DraftDecision prompt={prompt} submit={submit} disabled={disabled} />}
  </section>
}
