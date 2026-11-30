// Separate, offline operation after #53's byte-preservation attestation.
// This module never changes branches or checkpoints and never releases runtime.
import { execFileSync } from 'node:child_process'
import { realpath, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { sparseStoryPattern } from '@noveltea/engine'
import type { Kysely } from 'kysely'
import type { StudioDb } from '../studio-db'
import { projectStory } from '../studio-store'
import { fileManifest } from './git-storage'
import { manifestDigest } from '../migrations/catalog-plan'

const env = { PATH: process.env.PATH, HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' }
function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], { cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
}
function fail(message: string): never { throw new Error('Maintenance sparse alignment: ' + message) }
function inStory(path: string, story: string) { return path === story || path.startsWith(story + '/') }

/** Preflight every worktree before making any changes. Dirty outside-Story
 * content (including ignored files) is never removed to satisfy this step. */
export async function alignRetainedSparseWorktrees(db: Kysely<StudioDb>, workspace: string) {
  const rows = await db.selectFrom('threads')
    .innerJoin('stories', j => j.onRef('threads.storyId', '=', 'stories.id').onRef('threads.ownerId', '=', 'stories.ownerId'))
    .innerJoin('repositories', j => j.onRef('stories.repositoryId', '=', 'repositories.id').onRef('stories.ownerId', '=', 'repositories.ownerId'))
    .selectAll('stories').select(['threads.id as threadId', 'threads.worktreePath', 'threads.branchName',
      'repositories.sourceKind as repositorySourceKind', 'repositories.provider', 'repositories.remoteRepoId', 'repositories.remoteFullName',
      'repositories.defaultBranch', 'repositories.localRepoPath', 'repositories.localCommonDir', 'repositories.connectionId', 'repositories.bindingState', 'repositories.archivedAt as repositoryArchivedAt']).orderBy('threads.id').execute()
  const plans = []
  for (const row of rows) {
    const story = projectStory(row, workspace)
    if (!story.storySubdir) {
      if (story.sourceKind === 'github' || story.sourceKind === 'gitlab') fail('remote root Story is unsupported')
      continue // explicit historic local/managed root exception
    }
    const directory = row.worktreePath
    const expected = story.sourceKind === 'local' ? join(workspace, 'worktrees', row.ownerId, row.threadId)
      : join(story.repoPath, '..', 'worktrees', row.threadId)
    if (directory !== expected || await realpath(directory) !== directory ||
        await realpath(join(directory, story.storySubdir)) !== join(directory, story.storySubdir) ||
        !(await lstat(join(directory, story.storySubdir))).isDirectory() ||
        git(directory, 'symbolic-ref', '--short', 'HEAD').trim() !== row.branchName ||
        git(directory, 'rev-parse', '--path-format=absolute', '--git-common-dir').trim() !== git(story.repoPath, 'rev-parse', '--path-format=absolute', '--git-common-dir').trim())
      fail('Thread identity differs from the approved Repository layout')
    const scope = story.storySubdir
    const pattern = sparseStoryPattern(scope)
    const outside = ['.', ':(exclude,literal)' + scope]
    const index = git(directory, 'ls-files', '--stage', '-z')
    const tags = git(directory, 'ls-files', '-v', '-z').split('\0').filter(Boolean)
    if (tags.some(entry => /^[a-z]/.test(entry))) fail('assume-unchanged entries require review')
    if (git(directory, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored', '--no-renames', '--', ...outside))
      fail('outside-Story dirty or ignored content requires explicit resolution')
    if (index.split('\0').some(entry => /^\d+ [a-f0-9]+ [123]\t/.test(entry))) fail('unmerged index requires explicit resolution')
    const head = git(directory, 'rev-parse', 'HEAD').trim()
    const refs = git(directory, 'for-each-ref', '--format=%(refname) %(objectname)')
    const before = fileManifest(join(directory, scope))
    const scopedStatus = git(directory, '--literal-pathspecs', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored', '--no-renames', '--', scope)
    plans.push({ directory, pattern, scope, head, refs, index, before, scopedStatus, threadId: row.threadId })
  }
  const result = []
  for (const plan of plans) {
    git(plan.directory, 'sparse-checkout', 'set', '--no-cone', '--', plan.pattern)
    const after = fileManifest(join(plan.directory, plan.scope))
    const index = git(plan.directory, 'ls-files', '--stage', '-z')
    const status = git(plan.directory, '--literal-pathspecs', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored', '--no-renames', '--', plan.scope)
    if (!isDeepStrictEqual(after, plan.before) || index !== plan.index || status !== plan.scopedStatus ||
        git(plan.directory, 'rev-parse', 'HEAD').trim() !== plan.head ||
        git(plan.directory, 'for-each-ref', '--format=%(refname) %(objectname)') !== plan.refs)
      fail('sparse transition changed retained content, index, HEAD or refs; restore coordinated backup')
    const remaining = fileManifest(plan.directory, true).filter(entry => !inStory(entry.path, plan.scope) && !(entry.kind === 'directory' && plan.scope.startsWith(entry.path + '/')))
    if (remaining.length) fail('outside-Story materialization remains; restore coordinated backup')
    result.push({ threadId: plan.threadId, head: plan.head, indexSha256: manifestDigest(plan.index), storySha256: manifestDigest(after), refsSha256: manifestDigest(plan.refs) })
  }
  return result
}
