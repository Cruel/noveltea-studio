import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { RemoteRepositoryBrowser, StorySourcePicker } from '../src/components/remote-repository-browser'

test('Story source picker gates providers and keeps managed Stories available', () => {
  const html = renderToStaticMarkup(<StorySourcePicker value="github" local={false} hosts={['github']} onChange={() => {}} />)
  assert.match(html, /Studio-managed repository/)
  assert.match(html, /aria-pressed="true"[^>]*>GitHub/)
  assert.doesNotMatch(html, /GitLab|Connect local Git repository/)
  const local = renderToStaticMarkup(<StorySourcePicker value="managed" local hosts={[]} onChange={() => {}} />)
  assert.match(local, /Connect local Git repository/)
  assert.doesNotMatch(local, /GitHub|GitLab/)
})
test('remote browser renders repository selection and required Story subdirectory', () => {
  const html = renderToStaticMarkup(<RemoteRepositoryBrowser repositories={[{ id: '1', fullName: 'org/story', defaultBranch: 'main' }]}
    repositoryId="1" onRepository={() => {}} subdir="story" onSubdir={() => {}} loading={false} />)
  assert.match(html, /aria-pressed="true"[^>]*>org\/story/)
  assert.match(html, /Story subdirectory/)
  assert.match(html, /required=""/)
  assert.match(html, /value="story"/)
  assert.match(html, /data-slot="input"/)
})
