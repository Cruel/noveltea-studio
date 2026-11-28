import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { Inspector } from '../src/components/studio-workspace'

test('Story inspector has the three Milestone 1 tab slots', () => {
  const html = renderToStaticMarkup(<Inspector />)
  for (const tab of ['Outline', 'Explorer', 'Diff']) assert.match(html, new RegExp(tab))
  assert.match(html, /role="tablist"/)
})
