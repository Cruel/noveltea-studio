import assert from 'node:assert/strict'
import { test } from 'node:test'
import { validateInspectorSearch, validateThreadSearch, invalidInspectorParameters, threadSwitchSearch, selectionSearch, selectionApproval, shouldReloadThread, validateStorySearch } from '../src/lib/inspector-navigation'

const rev = 'a'.repeat(40)
const route = 'xxh3-128:' + 'b'.repeat(32)

test('Thread search validates individual parameters without rejecting the Thread', () => {
  const valid = { tab: 'read', file: 'characters/ada.md', record: 'character.ada', route, rev, scope: 'related' }
  assert.deepEqual(validateInspectorSearch(valid), valid)
  assert.deepEqual(invalidInspectorParameters(valid), [])
  assert.equal(validateThreadSearch({ tab: 'read', route: 'full' }).route, 'full')
  assert.deepEqual(invalidInspectorParameters({ route: 'full' }), [])
  const bad = { tab: 'not-a-tab', file: '../secret.md', record: 'not a record', route: 'invented', rev: 'abc', scope: 'all' }
  assert.deepEqual(invalidInspectorParameters(bad), Object.keys(bad))
  const canonical = validateThreadSearch(bad)
  assert.deepEqual(invalidInspectorParameters(canonical), Object.keys(bad))
  assert.deepEqual(validateThreadSearch(canonical), canonical)
  const fallback = validateInspectorSearch(canonical)
  assert.equal(fallback.tab, 'outline')
  for (const key of ['file', 'record', 'route', 'rev', 'scope'] as const) assert.equal(fallback[key], undefined)
  assert.equal(validateInspectorSearch({}).tab, 'outline')
  for (const file of ['/absolute.md', 'foo/../bar.md', 'foo//bar.md', 'foo\\bar.md', 'foo/.git/config.md']) {
    assert.equal(validateInspectorSearch({ file }).file, undefined)
  }
})

test('Thread switches carry only the tab, and approval navigation retains an exact checkpoint binding', () => {
  assert.deepEqual(threadSwitchSearch(validateInspectorSearch({ tab: 'read', file: 'characters/ada.md', record: 'character.ada', route, rev, scope: 'related' })), { tab: 'read' })
  assert.deepEqual(validateStorySearch({ tab: 'read', rev, route, file: 'characters/ada.md' }), { tab: 'read' })
  assert.deepEqual(validateStorySearch({ tab: 'invalid', rev }), {})
  const intent = { tab: 'diff' as const, threadId: 'thread-a', revision: { checkpointId: 'checkpoint', commitSha: 'c'.repeat(40), draftSha: rev } }
  assert.deepEqual(selectionSearch(intent), { tab: 'diff', file: undefined, record: undefined, rev })
  assert.deepEqual(selectionApproval(intent), { threadId: 'thread-a', ...intent.revision })
  assert.equal(selectionApproval({ ...intent, revision: rev }), undefined)
  const context = { resolvedPath: () => '/stories/story/thread-a' }
  assert.equal(shouldReloadThread({ context, location: { pathname: '/stories/story/thread-a' } }), false)
  assert.equal(shouldReloadThread({ context, location: { pathname: '/stories/story/thread-b' } }), true)
})
