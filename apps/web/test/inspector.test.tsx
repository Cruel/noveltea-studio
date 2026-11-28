import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { Inspector } from '../src/components/story-inspector'
import { Outline, Explorer, Diff } from '../src/components/story-inspector'
import { recordHighlights, applyInspectorEvent, type Catalog } from '../src/lib/story-inspector'

const catalog: Catalog = {
  revision: 'draft', commitSha: 'base', draftSha: 'draft', valid: true,
  records: [{ id: 'milestone.one', type: 'milestone', path: 'milestones/one.md', title: 'One', status: 'draft' },
    { id: 'authored-content.text', type: 'authored-content', path: 'authored-content/text.md', title: 'Text', status: 'draft', wordCount: 42 }],
  files: [{ path: 'milestones/one.md', size: 100 }, { path: 'authored-content/text.md', size: 150, wordCount: 42 }], diagnostics: [], readiness: { foundation: 'passed' }, approvedReadiness: {},
  totalWordCount: 42, routes: [{ id: 'route', wordCount: 42, totalMinutes: 3 }], commits: [], stagedPaths: [], verifiedPaths: [], milestoneIds: [],
}
test('Story inspector has four tabs and Outline groups native records and activity', () => {
  const html = renderToStaticMarkup(<Inspector />)
  for (const tab of ['Outline', 'Explorer', 'Diff', 'Timeline']) assert.match(html, new RegExp(tab))
  const activity = applyInspectorEvent({ milestoneIds: ['milestone.one'] }, {
    type: 'draft_snapshotted', ownerId: 'owner', threadId: 'thread', draftSha: 'draft', changedPaths: ['authored-content/text.md'],
  })
  const highlights = recordHighlights(catalog, activity)
  assert.deepEqual(highlights, { 'milestone.one': 'working', 'authored-content.text': 'staged' })
  const verified = applyInspectorEvent(activity, {
    type: 'checkpoint_committed', ownerId: 'owner', threadId: 'thread', commitSha: 'verified', changedPaths: ['authored-content/text.md'],
  })
  assert.deepEqual(recordHighlights(catalog, verified), { 'authored-content.text': 'verified' })
  const outline = renderToStaticMarkup(<Outline catalog={catalog} highlights={highlights} open={() => {}} />)
  for (const value of ['Milestones', 'Authored Content', 'working', 'staged', '42', 'passed']) assert.match(outline, new RegExp(value))
})
test('Explorer and Diff render read-only content without executing markup', () => {
  const explorer = renderToStaticMarkup(<Explorer files={catalog.files} selected="milestones/one.md" select={() => {}}
    markdown={'---\nid: milestone.one\n---\n# Heading\n<script>alert(1)</script>'} />)
  assert.match(explorer, /one.md/)
  assert.match(explorer, /42 words/)
  assert.match(explorer, /milestone.one/)
  assert.match(explorer, /<h1>Heading<\/h1>/)
  assert.doesNotMatch(explorer, /<script>/)
  const diff = renderToStaticMarkup(<Diff diff={{ revision: 'draft', base: 'base', files: [{ path: 'milestones/one.md', patch: '@@ -1 +1 @@\n-old\n+new' }] }} />)
  assert.match(diff, /-old/)
  assert.match(diff, /\+new/)
})
