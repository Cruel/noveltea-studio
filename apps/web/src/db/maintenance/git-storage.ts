import { maintenanceBoundary } from './boundary'
// Offline, disposable Git staging. Never import from runtime.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync,
  readdirSync, readlinkSync, realpathSync, writeFileSync, fsyncSync, renameSync,
} from 'node:fs'
import { dirname, isAbsolute, join, normalize, relative, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { manifestDigest } from '../migrations/catalog-plan'

export interface WorktreeSource { threadId: string; path: string }
export interface StorySource { storyId: string; repo: string; worktrees: readonly WorktreeSource[] }
export interface RepositoryGroup {
  kind: 'remote' | 'managed'
  sources: readonly StorySource[]
  /** A nonexistent, private destination on the target filesystem. */
  stage: string
}
type Ref = { name: string; sha: string; symbolic: string }
const env = {
  PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_LAZY_FETCH: '1',
  GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '',
  GIT_CONFIG_COUNT: '0',
}
function fail(reason: string): never { throw new Error('Git cutover: ' + reason) }
function git(path: string, ...args: string[]) {
  try {
    return execFileSync('git', ['--no-optional-locks', '-c', 'core.hooksPath=/dev/null', '-c', 'credential.helper=',
      '-c', 'core.fsmonitor=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-C', path, ...args],
    { env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 })
  } catch { fail('offline Git operation failed: ' + args[0]) }
}
const string = (buffer: Buffer) => {
  const text = buffer.toString('utf8')
  if (!Buffer.from(text).equals(buffer)) fail('non-UTF8 Git administration or path')
  return text
}
const lines = (buffer: Buffer) => string(buffer).trimEnd().split('\n').filter(Boolean)
const text = (path: string, ...args: string[]) => string(git(path, ...args)).trimEnd()
function canonical(path: string) {
  if (!isAbsolute(path) || normalize(path) !== path || realpathSync(path) !== path) fail('noncanonical source path')
}
function safeId(id: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) fail('unsafe identity')
}
function below(root: string, path: string) {
  const rel = relative(root, path)
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel))
}
function hashFile(path: string) {
  const hash = createHash('sha256')
  const fd = openSync(path, 'r')
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    let length: number
    while ((length = readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, length))
    return hash.digest('hex')
  } finally { closeSync(fd) }
}
function names(path: string): string[] {
  return readdirSync(path, { encoding: 'buffer' }).map(string).sort()
}
export function fileManifest(root: string, excludeGit = false) {
  const inodes = new Map<string, string>()
  const entries: { path: string; mode: number; kind: string; data: string }[] = []
  function walk(dir: string) {
    for (const name of names(dir)) {
      const path = join(dir, name)
      const rel = relative(root, path)
      if (excludeGit && rel === '.git') continue
      const stat = lstatSync(path)
      const mode = stat.mode & 0o7777
      if (stat.isDirectory()) {
        entries.push({ path: rel, mode, kind: 'directory', data: '' })
        walk(path)
      } else if (stat.isSymbolicLink()) {
        entries.push({ path: rel, mode, kind: 'symlink', data: string(readlinkSync(path, { encoding: 'buffer' })) })
      } else if (stat.isFile()) {
        const inode = stat.dev + ':' + stat.ino
        const previous = inodes.get(inode)
        entries.push({ path: rel, mode, kind: previous ? 'hardlink' : 'file', data: previous ?? hashFile(path) })
        inodes.set(inode, previous ?? rel)
      } else fail('unsupported special file in retained tree')
    }
  }
  walk(root)
  return entries
}
function copy(source: string, dest: string) {
  if (existsSync(dest)) fail('staging destination already exists')
  execFileSync('cp', ['-a', '--reflink=never', '--', source, dest], { env, stdio: 'ignore' })
  const from = lstatSync(source)
  const to = lstatSync(dest)
  if (from.mode !== to.mode || (from.isDirectory()
    ? !isDeepStrictEqual(fileManifest(source), fileManifest(dest))
    : !from.isFile() || !to.isFile() || hashFile(source) !== hashFile(dest))) fail('staged file copy differs')
}
function refs(repo: string): Ref[] {
  const result = lines(git(repo, 'for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)'))
    .map(line => {
      const [name, sha, symbolic] = line.split('\0')
      if (!name || !sha || symbolic === undefined || !/^[a-f0-9]{40,64}$/.test(sha)) fail('malformed ref inventory')
      return { name, sha, symbolic }
    })
  // for-each-ref omits dangling symbolic refs; record them from loose refs.
  const dir = join(repo, '.git', 'refs')
  function walk(path: string) {
    if (!existsSync(path)) return
    for (const name of names(path)) {
      const child = join(path, name)
      const stat = lstatSync(child)
      if (stat.isDirectory()) walk(child)
      else if (stat.isFile()) {
        const ref = relative(join(repo, '.git'), child)
        if (result.some(r => r.name === ref)) continue
        const content = readFileSync(child, 'utf8').trimEnd()
        if (!content.startsWith('ref: ')) fail('unreadable loose ref')
        result.push({ name: ref, sha: '', symbolic: content.slice(5) })
      } else fail('unsupported ref filesystem entry')
    }
  }
  walk(dir)
  return result.sort((a, b) => a.name.localeCompare(b.name))
}
function objects(repo: string) {
  return lines(git(repo, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname) %(objecttype)')).sort()
}
function checkAdmin(path: string) {
  for (const entry of fileManifest(path)) {
    if (entry.kind === 'symlink') fail('symlink in Git administrative state')
    const name = entry.path.split('/').at(-1)!
    if (name.endsWith('.lock') || ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-apply', 'rebase-merge', 'sequencer'].includes(name))
      fail('Git operation or lock in progress')
  }
}
function config(repo: string, path: string) {
  // No includes, filters, alternate ref backends or path-valued settings are
  // accepted by this staging adapter until explicitly inventoried.
  const output = string(git(repo, 'config', '--no-includes', '--file', path, '--null', '--list'))
  const allowed = /^(core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|autocrlf|symlinks|safecrlf)|user\.(name|email)|remote\.origin\.(url|fetch)|branch\.[^.]+\.(remote|merge)|extensions\.worktreeconfig)$/
  for (const entry of output.split('\0').filter(Boolean)) {
    const index = entry.indexOf('\n')
    const key = index === -1 ? entry : entry.slice(0, index)
    if (!allowed.test(key)) fail('unreviewed Git config key: ' + key)
    if (key === 'remote.origin.url') {
      const url = entry.slice(index + 1)
      if (!/^https:\/\/[^/@]+\//.test(url) || /[?#]/.test(url)) fail('remote origin is not a credential-free HTTPS URL')
    }
  }
  return output.split('\0').filter(Boolean).sort()
}
function status(path: string) {
  return git(path, 'status', '--porcelain=v2', '-z', '--untracked-files=all', '--ignored').toString('base64')
}
function worktreeState(path: string) {
  return {
    head: text(path, 'rev-parse', 'HEAD'),
    headFile: readFileSync(join(text(path, 'rev-parse', '--absolute-git-dir'), 'HEAD')).toString('base64'),
    index: git(path, 'ls-files', '--stage', '-z').toString('base64'),
    flags: git(path, 'ls-files', '-v', '-z').toString('base64'),
    status: status(path),
    files: fileManifest(path, true),
  }
}
function inventory(source: StorySource, kind: RepositoryGroup['kind']) {
  safeId(source.storyId)
  canonical(source.repo)
  const common = join(source.repo, '.git')
  if (!lstatSync(common).isDirectory()) fail('source primary is not a regular checkout')
  checkAdmin(common)
  const administrativeFiles = fileManifest(common)
  const configuration = config(source.repo, join(common, 'config'))
  if (text(source.repo, 'rev-parse', '--path-format=absolute', '--git-common-dir') !== common ||
    text(source.repo, 'rev-parse', '--show-object-format') !== 'sha1') fail('unsupported Git common directory or object format')
  if (existsSync(join(common, 'objects', 'info', 'alternates')) || existsSync(join(common, 'shallow')))
    fail('alternate or shallow storage requires an explicit conversion plan')
  if (existsSync(join(common, 'config.worktree'))) fail('primary per-worktree config requires review')
  const files = fileManifest(source.repo, true)
  const index = existsSync(join(common, 'index'))
  const scaffold = kind === 'remote' && !index && files.length === 0
  if (!scaffold && (!index || status(source.repo) !== '')) fail('primary has dirty or ambiguous working state')
  // Verify HEAD even for intentionally unmaterialized clones.
  const head = text(source.repo, 'rev-parse', 'HEAD')
  const headFile = readFileSync(join(common, 'HEAD'), 'utf8').trimEnd()
  const adminRoot = join(common, 'worktrees')
  const admins = existsSync(adminRoot) ? names(adminRoot) : []
  const worktrees = source.worktrees.map(w => {
    safeId(w.threadId)
    canonical(w.path)
    if (!lstatSync(join(w.path, '.git')).isFile()) fail('unexpected worktree gitfile')
    const admin = text(w.path, 'rev-parse', '--absolute-git-dir')
    if (dirname(admin) !== adminRoot || text(w.path, 'rev-parse', '--path-format=absolute', '--git-common-dir') !== common ||
      readFileSync(join(admin, 'gitdir'), 'utf8').trimEnd() !== join(w.path, '.git')) fail('unexpected worktree registration')
    if (existsSync(join(admin, 'locked'))) fail('locked worktree requires review')
    if (existsSync(join(admin, 'config.worktree'))) config(source.repo, join(admin, 'config.worktree'))
    return { ...w, admin, state: worktreeState(w.path) }
  })
  if (!isDeepStrictEqual(admins, worktrees.map(w => relative(adminRoot, w.admin)).sort()))
    fail('unowned or duplicate worktree registrations')
  git(source.repo, 'fsck', '--full', '--no-dangling')
  return { ...source, common, head, headFile, files, administrativeFiles, scaffold, configuration, worktrees,
    refs: refs(source.repo), objects: objects(source.repo), reachableCommits: lines(git(source.repo, 'rev-list', '--all')).sort() }
}
type SourceInventory = ReturnType<typeof inventory>
function isOrigin(ref: Ref) { return ref.name.startsWith('refs/remotes/origin/') }
function isCloneScaffold(source: SourceInventory, ref: Ref) {
  if (!source.scaffold || !ref.name.startsWith('refs/heads/') || ref.symbolic ||
    source.headFile !== 'ref: ' + ref.name || source.head !== ref.sha ||
    source.worktrees.some(w => Buffer.from(w.state.headFile, 'base64').toString('utf8').trimEnd() === 'ref: ' + ref.name)) return false
  const log = join(source.common, 'logs', ref.name)
  if (!existsSync(log)) return false
  const records = readFileSync(log, 'utf8').trimEnd().split('\n')
  return records.length === 1 && records[0]!.startsWith('0'.repeat(40) + ' ' + ref.sha + ' ') &&
    records[0]!.includes('\tclone: from ')
}
// A clone-created default's tracking configuration is source-specific
// evidence, not a common repository setting. Compare everything else exactly;
// only the proven clone scaffold's original origin/merge pair may differ.
function commonConfiguration(source: SourceInventory, kind: RepositoryGroup['kind']) {
  if (kind !== 'remote') return source.configuration
  const scaffold = source.refs.find(ref => isCloneScaffold(source, ref))
  if (!scaffold) return source.configuration
  const branch = scaffold.name.slice('refs/heads/'.length)
  const remote = 'branch.' + branch + '.remote\norigin'
  const merge = 'branch.' + branch + '.merge\n' + scaffold.name
  if (source.configuration.filter(entry => entry === remote).length !== 1 ||
    source.configuration.filter(entry => entry === merge).length !== 1) return source.configuration
  return source.configuration.filter(entry => entry !== remote && entry !== merge)
}
function mergedRefs(sources: SourceInventory[], kind: RepositoryGroup['kind']) {
  const result = new Map<string, Ref>()
  const scaffoldNames = new Set<string>()
  const privateNames = new Set<string>()
  function add(ref: Ref) {
    const old = result.get(ref.name)
    if (old && !isDeepStrictEqual(old, ref)) fail('private ref conflict: ' + ref.name)
    result.set(ref.name, ref)
  }
  for (const source of sources) {
    for (const ref of source.refs) {
      if (ref.name.startsWith('refs/noveltea/migration/')) fail('retention namespace already exists')
      if (kind === 'remote' && (isOrigin(ref) || isCloneScaffold(source, ref))) {
        if (ref.sha) add({ name: 'refs/noveltea/migration/' + source.storyId + '/refs/' + ref.name, sha: ref.sha, symbolic: '' })
        if (isOrigin(ref)) continue
        if (privateNames.has(ref.name)) fail('private/scaffold ref conflict')
        scaffoldNames.add(ref.name)
        if (source !== sources[0]) continue
      } else {
        if (scaffoldNames.has(ref.name)) fail('private/scaffold ref conflict')
        privateNames.add(ref.name)
      }
      add(ref)
    }
    // Protect every reflog commit (including deleted branch logs) before
    // moving any canonical observation, retaining the original logs as evidence.
    const logRoots = [join(source.common, 'logs'), ...source.worktrees.map(w => join(w.admin, 'logs'))]
    const commits = new Set(source.objects.filter(object => object.endsWith(' commit')).map(object => object.slice(0, 40)))
    const reachable = new Set(source.reachableCommits)
    for (const sha of commits) if (!reachable.has(sha))
      add({ name: 'refs/noveltea/migration/' + source.storyId + '/' + sha, sha, symbolic: '' })
    for (const root of logRoots) for (const entry of (existsSync(root) ? fileManifest(root).filter(e => e.kind === 'file') : [])) {
      for (const line of readFileSync(join(root, entry.path), 'utf8').split('\n').filter(Boolean)) {
        const [old, next] = line.split(' ')
        for (const sha of [old, next]) {
          if (!sha || !/^[a-f0-9]{40}$/.test(sha)) fail('malformed reflog record')
          if (sha === '0'.repeat(40)) continue
          if (!commits.has(sha)) fail('missing retained reflog commit')
          add({ name: 'refs/noveltea/migration/' + source.storyId + '/' + sha, sha, symbolic: '' })
        }
      }
    }
  }
  for (const name of result.keys()) {
    const segments = name.split('/')
    if (segments.some((_, i) => i > 1 && result.has(segments.slice(0, i).join('/')))) fail('ref file/directory conflict')
  }
  return result
}
function mergeObjects(source: string, target: string) {
  for (const name of names(source)) {
    const from = join(source, name)
    const to = join(target, name)
    if (!existsSync(to)) copy(from, to)
    else if (lstatSync(from).isDirectory() && lstatSync(to).isDirectory()) mergeObjects(from, to)
    else if (!lstatSync(from).isFile() || !lstatSync(to).isFile() || hashFile(from) !== hashFile(to))
      fail('object store filename/content conflict')
  }
}
function installRefs(repo: string, desired: Map<string, Ref>) {
  const currentRefs = new Map(refs(repo).map(ref => [ref.name, ref]))
  for (const existing of currentRefs.values()) {
    const next = desired.get(existing.name)
    if (isDeepStrictEqual(existing, next)) continue
    git(repo, 'update-ref', '--no-deref', '-d', existing.name)
    currentRefs.delete(existing.name)
  }
  for (const ref of desired.values()) {
    const current = currentRefs.get(ref.name)
    if (isDeepStrictEqual(current, ref)) continue
    if (ref.symbolic) git(repo, 'symbolic-ref', ref.name, ref.symbolic)
    else git(repo, 'update-ref', '--no-deref', ref.name, ref.sha)
  }
}
function links(checkout: string, admin: string, finalCheckout = checkout, finalAdmin = admin) {
  writeFileSync(join(checkout, '.git'), 'gitdir: ' + finalAdmin + '\n')
  writeFileSync(join(admin, 'gitdir'), join(finalCheckout, '.git') + '\n')
  writeFileSync(join(admin, 'commondir'), '../..\n')
}

/** Stage the supported owned-repository case; the source trees are never
 * changed. Unknown or ambiguous state is rejected, not normalized away.
 * The output is not an activation receipt and is never runtime-ready. */
export function inventoryRepositoryGroup(group: RepositoryGroup) {
  if (!group.sources.length || (group.kind === 'managed' && group.sources.length !== 1)) fail('invalid Repository group')
  const ids = new Set<string>()
  const paths = new Set<string>()
  for (const source of group.sources) {
    for (const key of ['story:' + source.storyId, ...source.worktrees.map(w => 'thread:' + w.threadId)]) {
      if (ids.has(key)) fail('duplicate Story or Thread identity')
      ids.add(key)
    }
    for (const path of [source.repo, ...source.worktrees.map(w => w.path)]) {
      if ([...paths].some(p => below(p, path) || below(path, p)) || below(path, group.stage) || below(group.stage, path)) fail('aliased or overlapping stage/source path')
      paths.add(path)
    }
  }
  if (!isAbsolute(group.stage) || normalize(group.stage) !== group.stage || existsSync(group.stage)) fail('invalid staging root')
  canonical(dirname(group.stage))
  const sources = group.sources.map(s => inventory(s, group.kind))
    .sort((a, b) => Number(b.scaffold) - Number(a.scaffold) || a.storyId.localeCompare(b.storyId))
  const primary = sources[0]!
  const desired = mergedRefs(sources, group.kind)
  const common = commonConfiguration(primary, group.kind)
  if (sources.some(s => !isDeepStrictEqual(commonConfiguration(s, group.kind), common))) fail('common config conflict')
  return { sources, refs: [...desired.values()].sort((a, b) => a.name.localeCompare(b.name)) }
}

export function stageRepositoryGroup(group: RepositoryGroup, approvedInventorySha256?: string) {
  const approved = inventoryRepositoryGroup(group)
  if (approvedInventorySha256 !== undefined && manifestDigest(approved) !== approvedInventorySha256)
    fail('source inventory changed after approval')
  const { sources } = approved
  const primary = sources[0]!
  const desired = new Map(approved.refs.map(ref => [ref.name, ref]))
  mkdirSync(group.stage, { mode: 0o700 })
  const repo = join(group.stage, 'repo')
  const common = join(repo, '.git')
  copy(primary.repo, repo)
  const retained = join(common, 'noveltea-migration')
  mkdirSync(retained, { mode: 0o700 })
  const adminRoot = join(common, 'worktrees')
  // No staged Git operation may read a live worktree via copied admin links.
  // Move copied admin records out of Git's registration area before rebuilding.
  const copied = join(retained, 'primary-admin')
  if (existsSync(adminRoot)) execFileSync('mv', ['--', adminRoot, copied], { env, stdio: 'ignore' })
  mkdirSync(adminRoot, { mode: 0o700 })
  mkdirSync(join(group.stage, 'worktrees'), { mode: 0o700 })
  for (const source of sources) {
    if (source !== primary) {
      mergeObjects(join(source.common, 'objects'), join(common, 'objects'))
      maintenanceBoundary('stage:object-union')
    }
    const logRoot = join(source.common, 'logs')
    if (existsSync(logRoot)) copy(logRoot, join(retained, source.storyId + '-logs'))
    for (const worktree of source.worktrees) {
      const checkout = join(group.stage, 'worktrees', worktree.threadId)
      const admin = join(adminRoot, worktree.threadId)
      copy(worktree.path, checkout)
      copy(worktree.admin, admin)
      links(checkout, admin)
    }
  }
  installRefs(repo, desired)
  // Preserve canonical private reflog bytes when the retained sources agree.
  // Differing histories remain separate under the source-specific audit copy.
  for (const ref of desired.values()) {
    if (ref.name.startsWith('refs/noveltea/migration/')) continue
    const candidates = sources.map(s => join(s.common, 'logs', ref.name)).filter(existsSync)
    if (!candidates.length || !candidates.every(p => hashFile(p) === hashFile(candidates[0]!))) continue
    const dest = join(common, 'logs', ref.name)
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 })
    writeFileSync(dest, readFileSync(candidates[0]!))
  }
  const actualRefs = refs(repo)
  for (const ref of desired.values()) if (!actualRefs.some(r => isDeepStrictEqual(r, ref))) fail('staged ref verification failed')
  if (actualRefs.length !== desired.size) fail('unexpected staged refs')
  const actualObjects = new Set(objects(repo))
  for (const source of sources) for (const object of source.objects) if (!actualObjects.has(object)) fail('missing staged object')
  for (const source of sources) for (const worktree of source.worktrees) {
    const path = join(group.stage, 'worktrees', worktree.threadId)
    if (text(path, 'rev-parse', '--path-format=absolute', '--git-common-dir') !== common ||
      !isDeepStrictEqual(worktreeState(path), worktree.state)) fail('staged Thread worktree verification failed')
  }
  if (!isDeepStrictEqual(fileManifest(repo, true), primary.files) || text(repo, 'rev-parse', 'HEAD') !== primary.head)
    fail('staged primary checkout differs')
  git(repo, 'fsck', '--full', '--no-dangling')
  return { sources, refs: [...desired.values()], objects: [...actualObjects].sort(), stageSha256: manifestDigest(fileManifest(group.stage)) }
}

/** Called only after the staged namespace has been atomically moved to its
 * approved canonical destination. No Git operation runs with stale links. */
export function activateRepositoryLinks(target: string, approved: ReturnType<typeof inventoryRepositoryGroup>, expectedObjects: string[]) {
  canonical(target)
  const repo = join(target, 'repo')
  const common = join(repo, '.git')
  for (const source of approved.sources) for (const worktree of source.worktrees) {
    const checkout = join(target, 'worktrees', worktree.threadId)
    const admin = join(common, 'worktrees', worktree.threadId)
    links(checkout, admin)
    if (text(checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir') !== common ||
      !isDeepStrictEqual(worktreeState(checkout), worktree.state)) fail('activated Thread state differs')
  }
  if (!isDeepStrictEqual(refs(repo), approved.refs) ||
    !isDeepStrictEqual(objects(repo), [...expectedObjects].sort()) ||
    !isDeepStrictEqual(fileManifest(repo, true), approved.sources[0]!.files) ||
    text(repo, 'rev-parse', 'HEAD') !== approved.sources[0]!.head) fail('activated Repository state differs')
  git(repo, 'fsck', '--full', '--no-dangling')
  return manifestDigest(fileManifest(target))
}

/** A local Repository is external and must not be consolidated or replaced.
 * Only the registered Thread checkout and its two link records are movable. */
export interface LocalWorktreeSource {
  ownerId: string; threadId: string; repositoryId: string; repo: string
  common: string; path: string; target: string
}
export function inventoryLocalRepository(repo: string, common: string) {
  canonical(repo); canonical(common)
  // External config can contain arbitrary user settings. Do not execute
  // configured filters, hooks or helpers or expose its values in evidence.
  for (const configPath of [join(common, 'config'), join(common, 'config.worktree')].filter(existsSync)) {
    const keys = lines(git(repo, 'config', '--no-includes', '--file', configPath, '--name-only', '--list'))
    if (keys.some(key => /^(include|filter\.|diff\.|core\.(worktree|attributesfile)|extensions\.(?!worktreeconfig$))/i.test(key)))
      fail('unreviewed external local Git configuration')
  }
  checkAdmin(common)
  if (text(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir') !== common ||
      text(repo, 'rev-parse', '--show-object-format') !== 'sha1') fail('external Repository identity mismatch')
  git(repo, 'fsck', '--full', '--no-dangling')
  return { repo, common, commonFiles: fileManifest(common), sourceFiles: fileManifest(repo, true) }
}
export function inventoryLocalWorktree(source: LocalWorktreeSource) {
  canonical(source.path)
  safeId(source.ownerId); safeId(source.threadId); safeId(source.repositoryId)
  const repository = inventoryLocalRepository(source.repo, source.common)
  if (text(source.path, 'rev-parse', '--path-format=absolute', '--git-common-dir') !== source.common ||
    !lstatSync(join(source.path, '.git')).isFile()) fail('external worktree registration mismatch')
  const admin = text(source.path, 'rev-parse', '--absolute-git-dir')
  if (dirname(admin) !== join(source.common, 'worktrees') ||
    readFileSync(join(admin, 'gitdir'), 'utf8').trimEnd() !== join(source.path, '.git') ||
    existsSync(join(admin, 'locked')) || existsSync(join(admin, 'config.worktree')))
    fail('unsupported external worktree administrative state')
  return { ...source, ...repository, admin, adminFiles: fileManifest(admin), state: worktreeState(source.path),
    gitfile: readFileSync(join(source.path, '.git'), 'utf8'), gitdir: readFileSync(join(admin, 'gitdir'), 'utf8') }
}
export type LocalWorktreeInventory = ReturnType<typeof inventoryLocalWorktree>
export function stageLocalWorktree(source: LocalWorktreeInventory, stage: string) {
  if (!isDeepStrictEqual(inventoryLocalWorktree(source), source)) fail('external worktree inventory changed')
  if (source.path === source.target) return { ...source, stage: null, stageSha256: null }
  mkdirSync(dirname(stage), { recursive: true, mode: 0o700 })
  copy(source.path, stage)
  return { ...source, stage, stageSha256: manifestDigest(fileManifest(stage)) }
}
export function activateLocalWorktree(source: LocalWorktreeInventory) {
  if (source.path !== source.target) {
    // Only the back pointer changes; the checkout's gitfile still points to
    // its original external admin directory.
    if (readFileSync(join(source.target, '.git'), 'utf8') !== source.gitfile ||
      readFileSync(join(source.admin, 'gitdir'), 'utf8') !== source.gitdir) fail('external admin links changed')
    replaceLocalGitdir(source, join(source.target, '.git') + '\n')
  }
  if (text(source.target, 'rev-parse', '--absolute-git-dir') !== source.admin ||
    !isDeepStrictEqual(worktreeState(source.target), source.state)) fail('activated local Thread differs')
  return manifestDigest(fileManifest(source.target))
}

/** Atomic replacement of the sole mutable external administrative file. */
export function replaceLocalGitdir(source: LocalWorktreeInventory, value: string) {
  const path = join(source.admin, 'gitdir')
  const temp = join(source.admin, '.noveltea-cutover-gitdir')
  const mode = lstatSync(path).mode & 0o777
  const fd = openSync(temp, 'wx', mode)
  try { writeFileSync(fd, value); fsyncSync(fd) } finally { closeSync(fd) }
  renameSync(temp, path)
  const directory = openSync(source.admin, 'r')
  try { fsyncSync(directory) } finally { closeSync(directory) }
}

export function repositoryIdentity(path: string) {
  canonical(path)
  if (text(path, 'rev-parse', '--show-toplevel') !== path) fail('source is not the canonical Repository checkout')
  const common = text(path, 'rev-parse', '--path-format=absolute', '--git-common-dir')
  canonical(common)
  return { root: path, common }
}

/** Validate a typed retained commit, not arbitrary user-authored text. */
export function verifyRetainedCommit(repo: string, sha: string) {
  if (!/^[a-f0-9]{40}$/.test(sha) || text(repo, 'cat-file', '-t', sha) !== 'commit')
    fail('invalid retained commit')
  git(repo, 'rev-parse', '--verify', sha + '^{tree}')
}
export function verifyRetainedRef(repo: string, ref: string, historicalDraft = false) {
  if (!ref.startsWith('refs/')) fail('invalid retained ref')
  git(repo, 'check-ref-format', ref)
  // Draft slots are mutable and are intentionally deleted when committed;
  // their historical commit SHAs are checked independently.
  const retained = refs(repo).find(r => r.name === ref)
  if (!retained && historicalDraft && ref.startsWith('refs/noveltea/drafts/')) return
  if (!retained?.sha) fail('missing retained ref')
  verifyRetainedCommit(repo, retained.sha)
}
