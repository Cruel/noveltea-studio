import assert from 'node:assert/strict'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import type { ThreadInspection } from '@noveltea/engine'
import { AuthorPromptCard, type ResumeResponse } from '../src/components/author-prompt-card'

test('Author interaction cards render and submit only permitted responses', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node, MutationObserver: dom.window.MutationObserver, getComputedStyle: dom.window.getComputedStyle.bind(dom.window) })
  const { render, cleanup, screen } = await import('@testing-library/react')
  const { default: userEvent } = await import('@testing-library/user-event')
  const user = userEvent.setup()
  const submissions: ResumeResponse[] = []
  const diffs: unknown[] = []
  const base = { checkpointId: 'checkpoint', commitSha: 'base', draftSha: 'draft', usage: { calls: 3, tokens: 20, elapsedMs: 40, costUsd: 0.2 }, budget: { maxModelCalls: 3 } }
  const card = (prompt: ThreadInspection['pendingAuthorPrompt']) => {
    cleanup()
    render(<AuthorPromptCard inspection={{ ...base, pendingAuthorPrompt: prompt } as ThreadInspection}
      submit={response => submissions.push(response)} disabled={false} openDiff={diff => diffs.push(diff)} />)
  }
  const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
  try {
    card({ kind: 'question_set', summary: 'Discovery', allowDelegateRemaining: true, questions: [
      { id: 'genre', prompt: 'Genre?', options: [{ id: 'm', label: 'Mystery' }], recommendedOptionId: 'm', allowFreeText: false, allowDelegation: false },
      { id: 'setting', prompt: 'Setting?', options: [], allowFreeText: true, allowDelegation: false },
      { id: 'tone', prompt: 'Tone?', options: [], allowFreeText: true, allowDelegation: true },
      { id: 'pace', prompt: 'Pace?', options: [], allowFreeText: true, allowDelegation: true },
    ] })
    assert.ok(screen.getByText('Recommended'))
    assert.ok(button('Submit answers').disabled)
    await user.click(screen.getByRole('radio', { name: 'Mystery' }))
    await user.click(screen.getByRole('checkbox', { name: 'Delegate remaining questions' }))
    assert.ok(button('Submit answers').disabled)
    await user.type(screen.getByLabelText('Setting? — your answer'), 'Harbor')
    await user.click(screen.getAllByRole('radio', { name: 'Decide for me' })[0]!)
    await user.click(button('Submit answers'))
    assert.deepEqual(submissions.pop(), { kind: 'question_set', answers: [
      { kind: 'option', questionId: 'genre', optionId: 'm' }, { kind: 'free_text', questionId: 'setting', text: 'Harbor' }, { kind: 'delegate', questionId: 'tone' },
    ], delegateRemaining: true, delegateFoundationApproval: false })

    card({ kind: 'foundation_approval', summary: 'Creative Direction', draftSha: 'draft', foundationPath: 'creative-direction/a.md', foundationId: 'creative-direction.a', foundationTitle: 'Harbor',
      decisions: [{ id: 'a', statement: 'Coastal mystery', origin: 'agent', authority: 'delegated' },
        { id: 'u', statement: 'Harbor', origin: 'user', authority: 'user-protected' }] })
    assert.ok(screen.getByText(/Origin: user · Authority: user-protected/))
    await user.click(screen.getByRole('button', { name: /Inspect staged diff/ }))
    assert.deepEqual(diffs.pop(), { checkpointId: 'checkpoint', commitSha: 'base', draftSha: 'draft' })
    await user.click(button('Approve as-is'))
    assert.deepEqual(submissions.pop(), { kind: 'foundation_approval', decision: 'approve', acceptedDecisionIds: [] })
    await user.click(screen.getByRole('checkbox', { name: /Coastal mystery/ }))
    await user.click(button('Approve selected decisions'))
    assert.deepEqual(submissions.pop(), { kind: 'foundation_approval', decision: 'approve', acceptedDecisionIds: ['a'] })
    assert.ok(button('Reject').disabled)
    await user.type(screen.getByLabelText('Feedback'), 'Change tone')
    await user.click(button('Request revisions'))
    assert.deepEqual(submissions.pop(), { kind: 'foundation_approval', decision: 'revise', feedback: 'Change tone' })

    const decision = { id: 'u', statement: 'Harbor', origin: 'user' as const, authority: 'user-protected' as const }
    const location = { path: 'creative-direction/a.md', pointer: '/decisions/0', line: 1, column: 1 }
    card({ kind: 'protected_canon_approval', summary: 'Protected change', draftSha: 'draft', requiresValidation: false, findings: [{
      code: 'protected-decision-changed', severity: 'error', decisionId: 'u', recordId: 'creative-direction.a', category: 'modified',
      baselineSha: 'base', before: decision, after: { ...decision, statement: 'Mountain' }, beforeLocation: location, afterLocation: location, message: 'Setting changed',
    }] })
    assert.ok(screen.getByText('Before: Harbor'))
    assert.ok(screen.getByText('After: Mountain'))
    await user.click(button('Approve Protected canon changes'))
    assert.deepEqual(submissions.pop(), { kind: 'protected_canon_approval', decision: 'approve', draftSha: 'draft' })
    await user.type(screen.getByLabelText('Feedback'), 'Keep harbor')
    await user.click(button('Reject'))
    assert.deepEqual(submissions.pop(), { kind: 'protected_canon_approval', decision: 'reject', draftSha: 'draft', feedback: 'Keep harbor' })

    card({ kind: 'validation_escalation', summary: 'Invalid draft', draftSha: 'draft', canAccept: false,
      protectionUnverified: true, diagnostics: [{ code: 'invalid', message: 'Missing metadata' }], milestoneReadiness: null })
    assert.equal(screen.queryByRole('button', { name: 'Accept draft' }), null)
    assert.ok(screen.getByText(/Missing metadata/))
    await user.type(screen.getByLabelText('Feedback'), 'Discard invalid file')
    await user.click(button('Discard draft'))
    assert.deepEqual(submissions.pop(), { kind: 'validation_escalation', decision: 'discard', draftSha: 'draft', feedback: 'Discard invalid file' })
    card({ kind: 'editorial_escalation', summary: 'Editorial issues', draftSha: 'draft', blockers: ['Clarify motivation'] })
    assert.ok(screen.getByText('Clarify motivation'))
    await user.click(button('Accept draft'))
    assert.deepEqual(submissions.pop(), { kind: 'editorial_escalation', decision: 'accept', draftSha: 'draft' })
    await user.type(screen.getByLabelText('Feedback'), 'Add motive')
    await user.click(button('Steer revisions'))
    assert.deepEqual(submissions.pop(), { kind: 'editorial_escalation', decision: 'steer', draftSha: 'draft', feedback: 'Add motive' })
    await user.click(button('Discard draft'))
    assert.deepEqual(submissions.pop(), { kind: 'editorial_escalation', decision: 'discard', draftSha: 'draft', feedback: 'Add motive' })

    card({ kind: 'turn_pause', reason: 'budget', limit: 'model_calls' })
    assert.ok(button('Resume Turn').disabled)
    await user.type(screen.getByRole('spinbutton', { name: /Model calls/ }), '3')
    assert.ok(button('Resume Turn').disabled)
    await user.clear(screen.getByRole('spinbutton', { name: /Model calls/ }))
    await user.type(screen.getByRole('spinbutton', { name: /Model calls/ }), '4')
    await user.click(button('Resume Turn'))
    assert.deepEqual(submissions.pop(), { kind: 'continue', budget: { maxModelCalls: 4 } })
    card({ kind: 'turn_pause', reason: 'requested' })
    await user.click(button('Resume Turn'))
    assert.deepEqual(submissions.pop(), { kind: 'continue' })
  } finally { cleanup(); dom.window.close() }
})
