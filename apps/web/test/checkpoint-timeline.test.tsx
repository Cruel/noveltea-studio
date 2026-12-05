import assert from 'node:assert/strict'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import type { ThreadView } from '../src/lib/turn-service'

test('Checkpoint timeline opens exact revisions, forks and explicitly rewinds a historical author pause', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost', pretendToBeVisual: true })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node, Element: dom.window.Element,
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window), MutationObserver: dom.window.MutationObserver, getComputedStyle: dom.window.getComputedStyle.bind(dom.window) })
  const { render, cleanup, screen, within } = await import('@testing-library/react')
  const { CheckpointTimeline } = await import('../src/components/checkpoint-timeline')
  const { default: userEvent } = await import('@testing-library/user-event')
  const user = userEvent.setup()
  const base = { parentCheckpointId: null, createdAt: '2026-01-01T00:00:00Z', step: 1, source: 'loop',
    commitSha: 'a'.repeat(40), draftSha: null, next: [], pendingAuthorPrompt: null,
    plan: [{ objective: 'Establish the setting', status: 'pending', skills: ['nt-story-discovery'] }],
    usage: { calls: 2, tokens: 30, costUsd: 0.01, elapsedMs: 50 }, budget: {}, reviewRound: 0, validationRetryCount: 0, cancelled: false, rescueRef: null }
  const pause = { ...base, checkpointId: 'older-pause', draftSha: 'b'.repeat(40), next: ['await_author'],
    pendingAuthorPrompt: { kind: 'question_set', summary: 'Discovery question', allowDelegateRemaining: false,
      questions: [{ id: 'setting', prompt: 'Where?', options: [], allowFreeText: true, allowDelegation: false }] } }
  const view = { busy: false, ancestry: { parentThreadId: 'parent-thread', checkpointId: 'parent-checkpoint', commitSha: base.commitSha },
    inspection: { checkpointId: 'latest', status: 'completed', checkpoints: [
      { ...base, checkpointId: 'latest', parentCheckpointId: 'older-pause' }, pause,
    ] } } as unknown as ThreadView
  const calls: unknown[] = []
  try {
    render(<CheckpointTimeline view={view} openDiff={sha => calls.push(sha)} openRead={sha => calls.push({ read: sha })} fork={async (id, title) => { calls.push({ id, title }) }}
      rewind={async (id, response) => { calls.push({ id, response }) }} />)
    assert.ok(screen.getByText(/parent-thread/))
    assert.equal(screen.getAllByText(/30 tokens/).length, 2)
    const old = within(screen.getByRole('article', { name: 'Checkpoint older-pause' }))
    assert.ok(old.getByText(/await author/i))
    assert.ok(old.getByText('Establish the setting · pending'))
    const latest = within(screen.getByRole('article', { name: 'Checkpoint latest' }))
    const details = latest.getByText('Revision details', { exact: true })
    assert.equal(details.closest('details')?.open, false)
    await user.click(details)
    assert.equal(details.closest('details')?.open, true)
    assert.ok(latest.getByText(base.commitSha, { exact: true }))
    await user.click(latest.getByRole('button', { name: 'Inspect commit diff' }))
    assert.equal(calls.pop(), base.commitSha)
    await user.click(old.getByRole('button', { name: 'Inspect draft diff' }))
    assert.equal(calls.pop(), pause.draftSha)
    await user.click(latest.getByRole('button', { name: 'Read commit' }))
    assert.deepEqual(calls.pop(), { read: base.commitSha })
    await user.click(old.getByRole('button', { name: 'Read draft' }))
    assert.deepEqual(calls.pop(), { read: pause.draftSha })
    await user.click(old.getByRole('button', { name: 'Fork' }))
    const fork = within(screen.getByRole('dialog', { name: 'Fork Thread' }))
    await user.type(fork.getByLabelText('Thread title'), 'Alternate')
    await user.click(fork.getByRole('button', { name: 'Create fork' }))
    assert.deepEqual(calls.pop(), { id: 'older-pause', title: 'Alternate' })
    assert.equal(screen.queryByRole('dialog', { name: 'Fork Thread' }), null)
    await user.click(old.getByRole('button', { name: 'Rewind' }))
    const rewind = within(screen.getByRole('dialog', { name: 'Rewind Thread' }))
    await user.type(rewind.getByLabelText('Where? Your answer'), 'Island')
    await user.click(rewind.getByRole('button', { name: 'Submit answers' }))
    assert.deepEqual(calls.pop(), { id: 'older-pause', response: { kind: 'question_set',
      answers: [{ kind: 'free_text', questionId: 'setting', text: 'Island' }], delegateRemaining: false, delegateFoundationApproval: false } })
    assert.equal(screen.queryByRole('dialog', { name: 'Rewind Thread' }), null)
  } finally { cleanup(); dom.window.close() }
})
