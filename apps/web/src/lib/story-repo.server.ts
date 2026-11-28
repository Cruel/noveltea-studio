import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, realpath, rm } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import type { Selectable } from 'kysely'
import type { Stories as StoriesTable, Threads } from '../db/studio-db'
import type { StudioStore, StoryInput, ThreadInput } from '../db/studio-store'

type Stories = Selectable<StoriesTable>
const exec = promisify(execFile)
async function git(cwd: string, ...args: string[]) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
    delete (env as NodeJS.ProcessEnv)[name]
  }
  return (await exec('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, env })).stdout.trim()
}

function segment(value: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(value)) throw new Error('Invalid Studio path identifier')
  return value
}

function title(value: string) {
  const result = value.trim()
  if (!result || result.length > 200) throw new Error('Title must contain 1–200 characters')
  return result
}

type CreateStory = { title: string } & (
  { sourceKind: 'managed' } |
  { sourceKind: 'local'; repoPath: string; storySubdir?: string }
)

export class StoryRepoManager {
  private readonly dataDir: string
  constructor(private readonly store: StudioStore, dataDir: string, private readonly authMode: 'local' | 'oauth' = 'local') {
    this.dataDir = resolve(dataDir)
  }

  private ownerPath(kind: 'repos' | 'worktrees', ownerId: string, id: string) {
    return join(this.dataDir, kind, segment(ownerId), segment(id))
  }

  private async prepareParent(path: string) {
    const parent = resolve(path, '..')
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 })
    let current = await realpath(this.dataDir)
    for (const part of relative(this.dataDir, parent).split(sep)) {
      current = join(current, segment(part))
      await mkdir(current, { mode: 0o700 }).catch(error => {
        if (error.code !== 'EEXIST') throw error
      })
      const info = await lstat(current)
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Studio storage path must not traverse symbolic links')
    }
  }

  async createStory(ownerId: string, input: CreateStory) {
    if (this.authMode === 'oauth' && input.sourceKind === 'local') throw new Response('Local repositories are disabled in OAuth mode', { status: 403 })
    const id = randomUUID()
    const storyTitle = title(input.title)
    const repoPath = input.sourceKind === 'managed'
      ? this.ownerPath('repos', ownerId, id)
      : await this.localRepo(input.repoPath)
    const storySubdir = input.sourceKind === 'managed' ? '' : await this.localSubdir(repoPath, input.storySubdir ?? '')
    const story: StoryInput = { id, title: storyTitle, sourceKind: input.sourceKind, repoPath, storySubdir }
    let createdRepo = false
    let initial: ThreadInput | undefined
    try {
      if (input.sourceKind === 'managed') {
        await this.prepareParent(repoPath)
        await mkdir(repoPath, { mode: 0o700 })
        createdRepo = true
        await git(repoPath, 'init', '-b', 'main')
        await git(repoPath, '-c', 'user.name=NovelTea Studio', '-c', 'user.email=studio@local.invalid',
          '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'Initialize Story')
      }
      initial = await this.attach(ownerId, story, 'Main')
      return await this.store.createStory(ownerId, story, initial)
    } catch (error) {
      if (initial) await this.rollbackAttachment(story, initial)
      if (createdRepo) await rm(repoPath, { recursive: true, force: true })
      throw error
    }
  }

  private async localRepo(input: string) {
    if (!isAbsolute(input)) throw new Error('Use an absolute local repository path')
    const path = await realpath(input)
    const root = await realpath(await git(path, 'rev-parse', '--show-toplevel'))
    if (root !== path) throw new Error('Select the Git repository root and enter the Story subdirectory separately')
    await git(root, 'rev-parse', '--verify', 'HEAD^{commit}')
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 })
    const dataRoot = await realpath(this.dataDir)
    const common = await realpath(await git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir'))
    if ([root, common].some(path => path === dataRoot || path.startsWith(dataRoot + sep))) {
      throw new Error('Studio-owned repositories and worktrees cannot be connected as local Stories')
    }
    return root
  }

  private async localSubdir(repoPath: string, input: string) {
    if (!input || input === '.') return ''
    if (isAbsolute(input) || input.split(/[\\/]/).some(p => p === '..' || p === '.git')) throw new Error('Invalid Story subdirectory')
    const path = resolve(repoPath, input)
    const subdir = relative(repoPath, path).split(sep).join('/')
    if (!subdir) return ''
    if (await realpath(path) !== path || !(await lstat(path)).isDirectory()) throw new Error('Story subdirectory must be a real directory')
    if (await git(repoPath, 'cat-file', '-t', 'HEAD:' + subdir) !== 'tree') throw new Error('Story subdirectory must exist in the committed repository')
    return subdir
  }

  private async attach(ownerId: string, story: StoryInput | Stories, name: string): Promise<ThreadInput> {
    const id = randomUUID()
    const branchName = 'studio/' + id
    const worktreePath = this.ownerPath('worktrees', ownerId, id)
    await this.prepareParent(worktreePath)
    const commit = await git(story.repoPath, 'rev-parse', '--verify', 'HEAD^{commit}')
    if (story.storySubdir && await git(story.repoPath, 'cat-file', '-t', commit + ':' + story.storySubdir) !== 'tree') {
      throw new Error('Story subdirectory does not exist at the repository HEAD')
    }
    await git(story.repoPath, 'worktree', 'add', '-b', branchName, worktreePath, commit)
    return { id, storyId: story.id, title: title(name), branchName, worktreePath, baseSha: commit }
  }

  private async rollbackAttachment(story: StoryInput | Stories, thread: ThreadInput) {
    await git(story.repoPath, 'worktree', 'remove', thread.worktreePath)
    await git(story.repoPath, 'branch', '-D', thread.branchName)
  }

  async createThread(ownerId: string, storyId: string, name: string) {
    const story = await this.store.getStory(ownerId, storyId)
    this.assertStoryAllowed(story)
    const thread = await this.attach(ownerId, story, title(name))
    try {
      return await this.store.createThread(ownerId, thread)
    } catch (error) {
      await this.rollbackAttachment(story, thread)
      throw error
    }
  }

  async prepareFork(ownerId: string, sourceThreadId: string, name: string) {
    const { story } = await this.resolveThread(ownerId, sourceThreadId)
    const id = randomUUID()
    const worktreePath = this.ownerPath('worktrees', ownerId, id)
    await this.prepareParent(worktreePath)
    return { id, storyId: story.id, title: title(name), branchName: 'studio/' + id,
      worktreePath, storyRoot: join(worktreePath, story.storySubdir) }
  }

  async renameThread(ownerId: string, id: string, name: string) {
    return this.store.renameThread(ownerId, id, title(name))
  }

  async archiveThread(ownerId: string, id: string) {
    return this.store.archiveThread(ownerId, id)
  }

  async resolveThread(ownerId: string, id: string) {
    const thread = await this.store.getThread(ownerId, id)
    const story = await this.store.getStory(ownerId, thread.storyId)
    this.assertStoryAllowed(story)
    this.assertThreadPath(ownerId, thread)
    await this.assertAttached(story, thread)
    const root = await realpath(thread.worktreePath)
    const storyRoot = join(root, story.storySubdir)
    if (await realpath(storyRoot) !== storyRoot || !(await lstat(storyRoot)).isDirectory()) throw new Error('Thread Story root mismatch')
    return { thread, story, storyRoot }
  }

  private assertStoryAllowed(story: Stories) {
    if (this.authMode === 'oauth' && story.sourceKind === 'local') throw new Response('Local repositories are disabled in OAuth mode', { status: 403 })
  }

  private assertThreadPath(ownerId: string, thread: Threads) {
    if (thread.worktreePath !== this.ownerPath('worktrees', ownerId, thread.id) || thread.branchName !== 'studio/' + thread.id) {
      throw new Error('Thread storage identity mismatch')
    }
  }

  private async assertAttached(story: Stories, thread: Threads) {
    const root = await realpath(thread.worktreePath)
    const expected = join(await realpath(this.dataDir), relative(this.dataDir, thread.worktreePath))
    if (root !== expected) throw new Error('Thread worktree path traverses a symbolic link')
    if (root !== await realpath(await git(root, 'rev-parse', '--show-toplevel'))) throw new Error('Thread worktree root mismatch')
    if (await git(root, 'symbolic-ref', '--short', 'HEAD') !== thread.branchName) throw new Error('Thread branch mismatch')
    const common = async (path: string) => realpath(await git(path, 'rev-parse', '--path-format=absolute', '--git-common-dir'))
    if (await common(root) !== await common(story.repoPath)) throw new Error('Thread repository mismatch')

  }

  async removeThreadWorktree(ownerId: string, id: string) {
    const thread = await this.store.getThread(ownerId, id)
    const story = await this.store.getStory(ownerId, thread.storyId)
    this.assertStoryAllowed(story)
    this.assertThreadPath(ownerId, thread)
    // Never force-delete uncommitted work. Git retains the branch and committed history.
    // If subsequent checkpoint or DB cleanup fails, retrying can finish it.
    const exists = await lstat(thread.worktreePath).then(() => true, error => {
      if (error.code === 'ENOENT') return false
      throw error
    })
    if (exists) {
      await this.assertAttached(story, thread)
      await git(story.repoPath, 'worktree', 'remove', thread.worktreePath)
    } else {
      const registered = await git(story.repoPath, 'worktree', 'list', '--porcelain', '-z')
      if (registered.split('\0').includes('worktree ' + thread.worktreePath)) {
        throw new Error('Thread worktree is missing but still registered with Git; repair it before deleting')
      }
    }
  }
}
