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
    card({ kind: 'question_set', summary: '**Discovery** <b>hidden</b> ![remote image](https://example.test/image.png) [unsafe link](javascript:alert%281%29)', allowDelegateRemaining: true, questions: [
      { id: 'genre', prompt: 'Genre?\n\nChoose a **direction**.', recommendation: '*Consider mystery.*', options: [{ id: 'm', label: 'Mystery', description: '**A mystery**' }], recommendedOptionId: 'm', allowFreeText: false, allowDelegation: false },
      { id: 'setting', prompt: 'Setting?', options: [], allowFreeText: true, allowDelegation: false },
      { id: 'tone', prompt: 'Tone?', options: [], allowFreeText: true, allowDelegation: true },
      { id: 'pace', prompt: 'Pace?', options: [], allowFreeText: true, allowDelegation: true },
    ] })
    assert.ok(screen.getByText('Recommended'))
    assert.equal(screen.getByText('Discovery').tagName, 'STRONG')
    assert.equal(screen.getByText('direction').closest('p')?.tagName, 'P')
    assert.equal(screen.getByText('A mystery').tagName, 'STRONG')
    assert.equal(screen.getByText('Consider mystery.').tagName, 'EM')
    assert.equal(screen.queryByRole('img'), null)
    assert.equal(screen.queryByRole('link'), null)
    assert.equal(document.querySelector('[src], [href]'), null)
    assert.equal(document.querySelector('b'), null)
    assert.ok(screen.getByText('remote image'))
    assert.ok(screen.getByText('unsafe link'))
    assert.equal(button('Submit answers').disabled, false)
    assert.match(screen.getByRole('status').textContent ?? '', /4 unanswered questions will be skipped/)
    await user.click(button('Submit answers'))
    assert.deepEqual(submissions.pop(), { kind: 'question_set', answers: [], delegateRemaining: false, delegateFoundationApproval: false })
    await user.click(screen.getByText('A mystery'))
    assert.equal(screen.getByRole('radio', { name: 'Mystery' }).getAttribute('aria-checked'), 'true')
    assert.equal(screen.getByRole('checkbox', { name: 'Delegate remaining questions' }).getAttribute('aria-disabled'), 'true')
    await user.click(button('Submit answers'))
    assert.deepEqual(submissions.pop(), { kind: 'question_set', answers: [{ kind: 'option', questionId: 'genre', optionId: 'm' }], delegateRemaining: false, delegateFoundationApproval: false })
    await user.type(screen.getByRole('textbox', { name: /Setting\? Your answer/i }), 'Harbor')
    await user.click(screen.getByRole('checkbox', { name: 'Delegate remaining questions' }))
    await user.click(screen.getAllByRole('radio', { name: 'Decide for me' })[0]!)
    await user.click(button('Submit answers'))
    assert.deepEqual(submissions.pop(), { kind: 'question_set', answers: [
      { kind: 'option', questionId: 'genre', optionId: 'm' }, { kind: 'free_text', questionId: 'setting', text: 'Harbor' }, { kind: 'delegate', questionId: 'tone' },
    ], delegateRemaining: true, delegateFoundationApproval: false })

    await user.click(screen.getByRole('button', { name: 'Clear answer: Tone?' }))
    await user.click(screen.getByRole('checkbox', { name: 'Delegate remaining questions' }))
    await user.click(screen.getByRole('checkbox', { name: 'Delegate Foundation approval' }))
    await user.click(button('Submit answers'))
    assert.deepEqual(submissions.pop(), { kind: 'question_set', answers: [
      { kind: 'option', questionId: 'genre', optionId: 'm' }, { kind: 'free_text', questionId: 'setting', text: 'Harbor' },
    ], delegateRemaining: false, delegateFoundationApproval: true })

    card({ kind: 'foundation_approval', summary: 'Creative Direction', draftSha: 'draft', foundationPath: 'creative-direction/a.md', foundationId: 'creative-direction.a', foundationTitle: 'Harbor',
      decisions: [{ id: 'a', statement: 'Coastal mystery', origin: 'agent', authority: 'delegated' },
        { id: 'u', statement: 'Harbor', origin: 'user', authority: 'user-protected' }] })
    assert.ok(screen.getByText(/Origin: user · Authority: user-protected/))
    await user.click(screen.getByRole('button', { name: /Inspect staged diff/ }))
    assert.deepEqual(diffs.pop(), { checkpointId: 'checkpoint', commitSha: 'base', draftSha: 'draft' })
    await user.click(button('Approve as-is'))
    assert.deepEqual(submissions.pop(), { kind: 'foundation_approval', decision: 'approve', acceptedDecisionIds: [] })
    await user.click(screen.getByText('Coastal mystery'))
    const proposal = screen.getByRole('checkbox', { name: /Coastal mystery/ })
    assert.equal(proposal.getAttribute('aria-checked'), 'true')
    proposal.focus()
    await user.keyboard(' ')
    assert.equal(proposal.getAttribute('aria-checked'), 'false')
    await user.keyboard(' ')
    assert.equal(proposal.getAttribute('aria-checked'), 'true')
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
    const finding = screen.getByRole('button', { name: /Native finding details/ })
    assert.equal(finding.getAttribute('aria-expanded'), 'false')
    await user.click(screen.getByText('Before: Harbor'))
    assert.equal(finding.getAttribute('aria-expanded'), 'true')
    assert.equal(submissions.length, 0, 'Inspecting a finding cannot approve Protected canon')
    finding.focus()
    await user.keyboard('{Enter}')
    assert.equal(finding.getAttribute('aria-expanded'), 'false')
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
    card({ kind: 'editorial_escalation', summary: '**Editorial issues**', draftSha: 'draft', blockers: ['*Clarify motivation* <script>unsafe()</script>'] })
    assert.equal(screen.getByText('Clarify motivation').tagName, 'EM')
    assert.equal(screen.getByText('Editorial issues').tagName, 'STRONG')
    assert.equal(document.querySelector('script'), null)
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
