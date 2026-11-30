import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { stageRepositoryGroup } from '../src/db/maintenance/git-storage'

function git(path: string, ...args: string[]) {
  return execFileSync('git', ['-C', path, ...args], { encoding: 'utf8' }).trim()
}
function source(root: string, id: string) {
  const repo = join(root, id, 'repo')
  const worktree = join(root, id, 'worktrees', id)
  mkdirSync(repo, { recursive: true })
  mkdirSync(join(root, id, 'worktrees'))
  git(repo, 'init', '-b', 'main')
  git(repo, 'config', 'user.name', 'Fixture')
  git(repo, 'config', 'user.email', 'fixture@example.invalid')
  writeFileSync(join(repo, 'book.md'), id)
  git(repo, 'add', '.')
  git(repo, 'commit', '-m', 'initial ' + id)
  git(repo, 'worktree', 'add', '-b', 'studio/' + id, worktree)
  writeFileSync(join(worktree, 'book.md'), 'staged ' + id)
  git(worktree, 'add', 'book.md')
  writeFileSync(join(worktree, 'book.md'), 'unstaged ' + id)
  writeFileSync(join(worktree, 'private.txt'), 'private ' + id)
  return { storyId: id, repo, worktrees: [{ threadId: id, path: worktree }], sha: git(repo, 'rev-parse', 'HEAD') }
}
test('staged repository retains exact private refs, dirty worktrees and original Git stores', () => {
  const root = mkdtempSync(join(tmpdir(), 'studio-git-cutover-'))
  try {
    const a = source(root, 'a')
    const target = join(root, 'target')
    stageRepositoryGroup({ kind: 'managed', sources: [a], stage: target })
    const checkout = join(target, 'worktrees', 'a')
    assert.equal(git(join(target, 'repo'), 'rev-parse', 'refs/heads/studio/a'), a.sha)
    assert.equal(git(checkout, 'status', '--porcelain=v2'), git(a.worktrees[0]!.path, 'status', '--porcelain=v2'))
    assert.equal(git(checkout, 'show', ':book.md'), 'staged a')
    assert.equal(readFileSync(join(checkout, 'book.md'), 'utf8'), 'unstaged a')
    assert.equal(readFileSync(join(checkout, 'private.txt'), 'utf8'), 'private a')
    assert.equal(git(a.worktrees[0]!.path, 'rev-parse', 'HEAD'), a.sha)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
test('remote consolidation rejects conflicting private heads without touching either source', () => {
  const root = mkdtempSync(join(tmpdir(), 'studio-git-cutover-'))
  try {
    const a = source(root, 'a')
    const b = source(root, 'b')
    const target = join(root, 'target')
    assert.throws(() => stageRepositoryGroup({ kind: 'remote', sources: [a, b], stage: target }), /conflict/)
    assert.equal(git(a.repo, 'rev-parse', 'main'), a.sha)
    assert.equal(git(b.repo, 'rev-parse', 'main'), b.sha)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('remote clones retain differing upstream observations and all private objects without asserting an upstream tip', () => {
  const root = mkdtempSync(join(tmpdir(), 'studio-remote-cutover-'))
  try {
    const upstream = source(root, 'upstream').repo
    function clone(id: string) {
      const repo = join(root, id, 'repo')
      const worktree = join(root, id, 'worktrees', id)
      mkdirSync(join(root, id, 'worktrees'), { recursive: true })
      git(root, 'clone', '--no-checkout', '--no-hardlinks', upstream, repo)
      git(repo, 'remote', 'set-url', 'origin', 'https://example.invalid/owner/repo.git')
      const sha = git(repo, 'rev-parse', 'HEAD')
      git(repo, 'worktree', 'add', '-b', 'studio/' + id, worktree, sha)
      return { storyId: id, repo, worktrees: [{ threadId: id, path: worktree }], sha }
    }
    const a = clone('a')
    writeFileSync(join(upstream, 'book.md'), 'new upstream revision')
    git(upstream, 'add', '.')
    git(upstream, 'commit', '-m', 'new upstream revision')
    const b = clone('b')
    const target = join(root, 'target')
    const unreachable = git(b.repo, 'hash-object', '-w', '--stdin') // empty input, retained even though unreachable
    stageRepositoryGroup({ kind: 'remote', sources: [b, a], stage: target })
    const repo = join(target, 'repo')
    assert.equal(git(repo, 'rev-parse', 'refs/noveltea/migration/a/refs/refs/remotes/origin/main'), a.sha)
    assert.equal(git(repo, 'rev-parse', 'refs/noveltea/migration/b/refs/refs/remotes/origin/main'), b.sha)
    assert.equal(git(repo, 'for-each-ref', 'refs/remotes/origin'), '')
    assert.equal(git(repo, 'rev-parse', 'refs/heads/studio/a'), a.sha)
    assert.equal(git(repo, 'rev-parse', 'refs/heads/studio/b'), b.sha)
    assert.equal(git(repo, 'cat-file', '-t', unreachable), 'blob')
    assert.equal(git(b.repo, 'rev-parse', 'refs/remotes/origin/main'), b.sha)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
