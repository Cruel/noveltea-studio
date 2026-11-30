import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, symlinkSync, existsSync } from 'node:fs'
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

test('dirty linked deletions survive but dirty or ambiguous primary checkouts block conversion', () => {
  const root = mkdtempSync(join(tmpdir(), 'studio-primary-cutover-'))
  try {
    const a = source(root, 'a')
    const linked = a.worktrees[0]!.path
    git(linked, 'rm', '-f', 'book.md')
    const before = git(linked, 'status', '--porcelain=v2')
    const staged = join(root, 'target')
    stageRepositoryGroup({ kind: 'managed', sources: [a], stage: staged })
    assert.equal(git(join(staged, 'worktrees', 'a'), 'status', '--porcelain=v2'), before)
    assert.equal(existsSync(join(staged, 'worktrees', 'a', 'book.md')), false)
    git(a.repo, 'rm', 'book.md')
    const emptyIndex = join(a.repo, '.git', 'index')
    assert.ok(existsSync(emptyIndex))
    assert.throws(() => stageRepositoryGroup({ kind: 'remote', sources: [a], stage: join(root, 'dirty') }), /dirty or ambiguous/)
    assert.ok(existsSync(emptyIndex))
    git(a.repo, 'reset', '--hard', 'HEAD')
    writeFileSync(join(a.repo, 'private.txt'), 'untracked')
    assert.throws(() => stageRepositoryGroup({ kind: 'managed', sources: [a], stage: join(root, 'untracked') }), /dirty or ambiguous/)
    rmSync(join(a.repo, 'private.txt'))
    writeFileSync(join(a.repo, '.git', 'info', 'exclude'), 'ignored.bin\n')
    writeFileSync(join(a.repo, 'ignored.bin'), Buffer.from([0,255]))
    assert.throws(() => stageRepositoryGroup({ kind: 'managed', sources: [a], stage: join(root, 'ignored') }), /dirty or ambiguous/)
    rmSync(join(a.repo, 'ignored.bin'))
    rmSync(emptyIndex)
    assert.throws(() => stageRepositoryGroup({ kind: 'remote', sources: [a], stage: join(root, 'missing-index') }), /dirty or ambiguous/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('invalid Git storage rejects locks, admin symlinks, missing objects and incompatible formats without staging', () => {
  const root = mkdtempSync(join(tmpdir(), 'studio-unsafe-cutover-'))
  try {
    const a = source(root, 'a')
    const common = join(a.repo, '.git')
    const target = join(root, 'target')
    const stage = () => stageRepositoryGroup({ kind: 'managed', sources: [a], stage: target })
    writeFileSync(join(common, 'index.lock'), '')
    assert.throws(stage, /lock in progress/)
    rmSync(join(common, 'index.lock'))
    symlinkSync(join(root, 'absent'), join(common, 'unsafe'))
    assert.throws(stage, /symlink/)
    rmSync(join(common, 'unsafe'))
    const object = git(a.repo, 'rev-parse', 'HEAD:book.md')
    rmSync(join(common, 'objects', object.slice(0,2), object.slice(2)))
    assert.throws(stage, /offline Git operation failed/)
    assert.equal(existsSync(target), false)
    const incompatible = join(root, 'sha256')
    mkdirSync(incompatible)
    git(incompatible, 'init', '--object-format=sha256', '-b', 'main')
    git(incompatible, 'config', 'user.name', 'Fixture')
    git(incompatible, 'config', 'user.email', 'fixture@example.invalid')
    git(incompatible, 'commit', '--allow-empty', '-m', 'sha256')
    assert.throws(() => stageRepositoryGroup({kind:'managed',sources:[{storyId:'sha256',repo:incompatible,worktrees:[]}],stage:target}), /unreviewed Git config|unsupported Git/)
    assert.equal(existsSync(target), false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('non-ancestor upstream observations and distinct clone default branches retain exact source identities', () => {
  const root = mkdtempSync(join(tmpdir(), 'studio-divergent-cutover-'))
  try {
    const upstream = source(root, 'upstream').repo
    function clone(id: string) {
      const repo = join(root, id, 'repo')
      mkdirSync(join(root,id), { recursive: true })
      git(root,'clone','--no-checkout','--no-hardlinks',upstream,repo)
      git(repo,'remote','set-url','origin','https://example.invalid/owner/repo.git')
      return { storyId: id, repo, worktrees: [], sha: git(repo,'rev-parse','HEAD') }
    }
    const a = clone('a')
    git(upstream, 'checkout', '--orphan', 'release')
    writeFileSync(join(upstream,'book.md'),'unrelated upstream history')
    git(upstream,'add','.')
    git(upstream,'commit','-m','replacement root')
    git(upstream,'update-ref','refs/heads/main','HEAD')
    const b = clone('b')
    assert.notEqual(a.sha,b.sha)
    // Compare in the upstream, where both histories are still present.
    assert.throws(() => git(upstream, 'merge-base', a.sha,b.sha))
    // A missing tracking observation is not a conflict.
    git(b.repo,'update-ref','-d','refs/remotes/origin/main')
    const target = join(root,'target')
    const staged = stageRepositoryGroup({kind:'remote',sources:[b,a],stage:target})
    const repo = join(target,'repo')
    assert.equal(git(repo,'rev-parse','refs/noveltea/migration/a/refs/refs/heads/main'),a.sha)
    assert.equal(git(repo,'rev-parse','refs/noveltea/migration/b/refs/refs/heads/release'),b.sha)
    assert.equal(git(repo,'rev-parse','refs/noveltea/migration/b/refs/refs/remotes/origin/HEAD'),b.sha)
    assert.equal(git(repo,'for-each-ref','refs/remotes/origin'),'')
    assert.equal(git(repo,'symbolic-ref','HEAD'),'refs/heads/main')
    assert.equal(staged.sources.find(s=>s.storyId==='b')!.refs.find(r=>r.name==='refs/remotes/origin/HEAD')!.symbolic,'refs/remotes/origin/release')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
