import assert from 'node:assert/strict'
import { readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Catalog } from '../src/lib/story-inspector'

// Modify the real branching Harbor Note example so the lexical order of
// every chronological record type is the reverse of the narrative order.
export async function makePrerequisitesOnly(root: string) {
  for (const directory of await readdir(root)) {
    for (const file of await readdir(join(root, directory))) {
      const path = join(root, directory, file)
      const text = (await readFile(path, 'utf8'))
        .replaceAll('event.find-note', 'event.z-find-note')
        .replaceAll('event.share-note', 'event.a-share-note')
        .replaceAll('authored-content.note-text', 'authored-content.z-note-text')
        .replace('after: [event.z-find-note]', 'after: []')
      await writeFile(path, text)
    }
  }
  await rename(join(root, 'events/find-note.md'), join(root, 'events/z-find-note.md'))
  await rename(join(root, 'events/share-note.md'), join(root, 'events/a-share-note.md'))
  const milestone = await readFile(join(root, 'milestones/note-decided.md'), 'utf8')
  await rename(join(root, 'milestones/note-decided.md'), join(root, 'milestones/a-decided.md'))
  await writeFile(join(root, 'milestones/a-decided.md'), milestone.replace('milestone.note-decided', 'milestone.a-decided'))
  await writeFile(join(root, 'milestones/z-found.md'), milestone
    .replace('milestone.note-decided', 'milestone.z-found').replace('[event.a-share-note]', '[event.z-find-note]'))
  const content = await readFile(join(root, 'authored-content/note-text.md'), 'utf8')
  await rename(join(root, 'authored-content/note-text.md'), join(root, 'authored-content/z-note-text.md'))
  await writeFile(join(root, 'authored-content/a-end.md'), content
    .replace('authored-content.z-note-text', 'authored-content.a-end')
    .replace('events: [event.z-find-note, event.a-share-note]', 'events: [event.a-share-note]')
    .replace('revelations: [revelation.warning-read]', 'revelations: []'))
}

export async function addUnboundMilestone(root: string) {
  const milestone = await readFile(join(root, 'milestones/a-decided.md'), 'utf8')
  await writeFile(join(root, 'milestones/aa-planned.md'), milestone
    .replace('milestone.a-decided', 'milestone.aa-planned')
    .replace('status: draft', 'status: draft\ncompleteness: partial')
    .replace('any_of:\n    - [event.a-share-note]', 'any_of: []'))
}

export function assertNativeChronology(catalog: Catalog, partial = false) {
  const layers = (type: string) => catalog.records.filter(r => r.type === type).map(r => [r.id, r.chronologyLayer])
  assert.equal(catalog.valid, true)
  assert.deepEqual(layers('event'), [['event.z-find-note', 0], ['event.a-share-note', 1]])
  assert.deepEqual(layers('milestone'), [
    ['milestone.z-found', 0], ['milestone.a-decided', 1], ...(partial ? [['milestone.aa-planned', null]] : []),
  ])
  assert.deepEqual(layers('authored-content'), [['authored-content.z-note-text', 0], ['authored-content.a-end', 1]])
  if (partial) {
    assert.deepEqual(catalog.records.find(r => r.id === 'milestone.aa-planned')?.fulfillment, { any_of: [] })
    assert.deepEqual(catalog.routes, [])
  } else {
    assert.equal(catalog.routes.length, 2)
    for (const route of catalog.routes) {
      assert.deepEqual(route.completedEvents, ['event.z-find-note', 'event.a-share-note'])
      assert.equal(route.chosenBranches[0], 'event.z-find-note#compare/recognize')
      assert.deepEqual(route.milestones.map(m => m.milestoneId), ['milestone.z-found', 'milestone.a-decided'])
      assert.deepEqual(route.authoredContentIds, ['authored-content.z-note-text', 'authored-content.a-end'])
      assert.equal(route.choiceOutcomes[0]?.title, 'Show the Note?')
    }
  }
}
