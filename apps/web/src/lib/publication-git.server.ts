import { execFile, spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { runNovelteaNarrative } from '@noveltea/engine'
import { z } from 'zod'
import type { GitProvider } from './auth-config'
import type { PublicationPreview } from './publication'
import { remoteGit } from './remote-git.server'
import { cacheLimits } from './remote-cache.server'
import { authError } from './session.server'

const exec = promisify(execFile)
export const commitShaSchema = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/)
const sha = commitShaSchema
const diagnostic = z.object({ code: z.string(), message: z.string(), severity: z.string(), path: z.string().optional() })
export type ImportDiagnostic = z.infer<typeof diagnostic>
const decision = z.object({ statement: z.string(), origin: z.enum(['user', 'agent']), authority: z.enum(['user-protected', 'delegated']) })
const finding = z.object({
  decisionId: z.string(), category: z.string(), message: z.string(), baselineSha: sha,
  before: decision, after: decision.nullable(),
})
const reportSchema = z.object({
  protocolVersion: z.literal(1), exitCode: z.union([z.literal(0), z.literal(1)]), success: z.boolean(),
  diagnostics: z.array(diagnostic),
  summary: z.object({
    authorization: z.object({ status: z.string() }),
    protection: z.object({ status: z.string(), base: sha.optional(), findings: z.array(finding) }),
  }).optional(),
})
export type PublicationRevision = { worktreePath: string; storyRoot: string; baseSha: string; remoteBranch: string }
export type PublicationCredentials = { provider: GitProvider; cloneURL: string; token: string }

const gitEnv = () => ({ PATH: process.env.PATH, HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1' })
async function git(cwd: string, ...args: string[]) {
  return (await exec('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, env: gitEnv(), timeout: 30_000, maxBuffer: 16 * 1024 * 1024 })).stdout.trim()
}
const conflict = (message: string) => authError(409, message)

export async function pinnedHead(revision: PublicationRevision, expected?: string) {
  const head = sha.parse(await git(revision.worktreePath, 'rev-parse', '--verify', 'HEAD^{commit}'))
  if (expected && head !== expected) throw conflict('Thread revision changed; refresh the Publish Sheet.')
  if (await git(revision.worktreePath, 'symbolic-ref', '--short', 'HEAD') !== revision.remoteBranch)
    throw conflict('Thread branch changed.')
  return head
}

async function assertClean(revision: PublicationRevision, head: string) {
  await pinnedHead(revision, head)
  if (await git(revision.worktreePath, 'status', '--porcelain=v1', '--untracked-files=all'))
    throw conflict('Uncommitted files remain in the Thread worktree.')
  const subdir = relative(revision.worktreePath, revision.storyRoot)
  if (subdir === '..' || subdir.startsWith('..' + sep)) throw conflict('Invalid Story scope.')
  const entries = await git(revision.worktreePath, '--literal-pathspecs', 'ls-tree', '-r', '-z', head, '--', subdir || '.')
  if (entries.split('\0').some(entry => /^(120000|160000) /.test(entry) || /(?:\t|\/)\.gitmodules$/.test(entry)))
    throw conflict('Publication cannot include symbolic links or submodules.')
}

async function writeBlob(cwd: string, oid: string, destination: string) {
  const child = spawn('git', ['cat-file', 'blob', oid], { cwd, env: gitEnv(), stdio: ['ignore', 'pipe', 'ignore'],
    signal: AbortSignal.timeout(30_000) })
  try {
    const [[code]] = await Promise.all([once(child, 'close'), pipeline(child.stdout, createWriteStream(destination, { flags: 'wx' }))])
    if (code !== 0) throw new Error('Cannot read committed Story blob')
  } finally { if (child.exitCode === null) child.kill() }
}

/** Materialize the exact committed Markdown bytes in a private Git-backed
 * snapshot. No live worktree files, checkout filters, export attributes, or
 * untracked files can influence validation. Native validation only reads
 * regular Markdown files; its --base lookup uses the same Git object history. */
async function withCommittedStory<T>(revision: PublicationRevision, head: string, validate: (root: string) => Promise<T>) {
  const subdir = relative(revision.worktreePath, revision.storyRoot)
  if (subdir === '..' || subdir.startsWith('..' + sep)) throw new Error('Invalid Story snapshot scope')
  const cwd = revision.worktreePath
  const objects = await git(cwd, 'rev-parse', '--path-format=absolute', '--git-path', 'objects')
  if (!objects.startsWith('/') || /[\r\n]/.test(objects)) throw new Error('Invalid Git object directory')
  const raw = await git(cwd, '--literal-pathspecs', 'ls-tree', '-r', '-l', '-z', '--full-tree', head, '--', subdir || '.')
  const entries = raw.split('\0').filter(Boolean).flatMap(entry => {
    const match = /^(100644|100755) blob ([a-f0-9]+)\s+(\d+)\t([\s\S]+)$/.exec(entry)
    if (!match) throw new Error('Unsupported committed Story entry')
    const [, , oid, size, path] = match
    if (!sha.safeParse(oid).success || !path || path.includes('\uFFFD') || path.includes('\\') ||
        path.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git') ||
        (subdir && !path.startsWith(subdir + '/'))) throw new Error('Invalid committed Story path')
    return path.endsWith('.md') ? [{ oid: oid!, size: Number(size), path }] : []
  })
  const limits = cacheLimits()
  if (entries.length > limits.storyBlobs || entries.reduce((total, e) => total + e.size, 0) > limits.storyBytes)
    throw new Error('Committed Story exceeds snapshot quota')
  const snapshot = await mkdtemp(join(tmpdir(), 'studio-publication-'))
  try {
    await git(snapshot, 'init', '--quiet', '--object-format=' + (head.length === 64 ? 'sha256' : 'sha1'))
    await writeFile(join(snapshot, '.git/objects/info/alternates'), objects + '\n', { flag: 'wx' })
    await git(snapshot, 'update-ref', '--no-deref', 'HEAD', head)
    const storyRoot = join(snapshot, subdir)
    await mkdir(storyRoot, { recursive: true })
    for (let i = 0; i < entries.length; i += 16) {
      const batch = await Promise.allSettled(entries.slice(i, i + 16).map(async entry => {
        const destination = join(snapshot, entry.path)
        await mkdir(dirname(destination), { recursive: true })
        await writeBlob(cwd, entry.oid, destination)
      }))
      if (batch.some(result => result.status === 'rejected')) throw new Error('Could not materialize committed Story')
    }
    return await validate(storyRoot)
  } finally { await rm(snapshot, { recursive: true, force: true }) }
}

export async function validateImportedStory(revision: PublicationRevision, head: string): Promise<ImportDiagnostic[]> {
  await assertClean(revision, head)
  try {
    const result = await withCommittedStory(revision, head, storyRoot =>
      runNovelteaNarrative({ subcommand: 'validate', args: ['--summary'] }, { storyRoot, maxOutputBytes: 16 * 1024 * 1024 }))
    if (!result.truncated) {
      const report = reportSchema.omit({ summary: true }).parse(JSON.parse(result.stdout))
      if (report.exitCode === result.exitCode && report.success === (result.exitCode === 0)) return report.diagnostics
    }
  } catch { /* Never silently claim that native validation completed. */ }
  throw authError(409, 'Native Story validation could not complete. Check the installed NovelTea CLI and retry import.')
}

export async function preflightRevision(revision: PublicationRevision, commitSha: string): Promise<Pick<PublicationPreview, 'diagnostics' | 'protection' | 'protectedFindings' | 'blockers'>> {
  await assertClean(revision, commitSha)
  const blockers: string[] = []
  if (revision.baseSha === commitSha) blockers.push('No committed changes to publish.')
  const baseVerified = await git(revision.worktreePath, 'merge-base', '--is-ancestor', revision.baseSha, commitSha).then(() => true, () => false)
  if (!baseVerified) blockers.push('Thread history no longer descends from its pinned baseline.')
  let report: z.infer<typeof reportSchema> | undefined
  try {
    const result = await withCommittedStory(revision, commitSha, storyRoot =>
      runNovelteaNarrative({ subcommand: 'validate', args: ['--base', revision.baseSha, '--summary'] },
        { storyRoot, maxOutputBytes: 16 * 1024 * 1024 }))
    if (!result.truncated) {
      const parsed = reportSchema.parse(JSON.parse(result.stdout))
      if (parsed.exitCode === result.exitCode && parsed.success === (result.exitCode === 0)) report = parsed
    }
  } catch { /* Native errors and incomplete reports never grant authority. */ }
  await assertClean(revision, commitSha)
  const diagnostics = report?.diagnostics ?? []
  const protection = report?.summary?.protection
  const authorization = report?.summary?.authorization.status
  const protectedFindings = protection?.findings ?? []
  // The native CLI checks an empty, committed Story baseline too (zero checked
  // decisions). Missing/invalid Git history is never treated as an empty baseline.
  const checked = baseVerified && protection?.status === 'checked' && protection.base === revision.baseSha &&
    protectedFindings.every(f => f.baselineSha === revision.baseSha) &&
    !diagnostics.some(d => d.code === 'protected-record-unverified' || d.code === 'duplicate-id') &&
    (authorization === 'unchanged' && protectedFindings.length === 0 || authorization === 'approval-required' && protectedFindings.length > 0)
  if (!checked) blockers.push('Native Protected canon verification is unavailable or indeterminate.')
  if (diagnostics.some(d => d.severity === 'error' || !['warning', 'info'].includes(d.severity)) ||
      !report || (report.exitCode !== 0 && !protectedFindings.length))
    blockers.push('Native structural validation did not pass.')
  return { diagnostics, protection: checked ? 'checked' : 'unverified', protectedFindings, blockers }
}

async function remoteHead(revision: PublicationRevision, credentials: PublicationCredentials, branch = revision.remoteBranch) {
  const ref = 'refs/heads/' + branch
  const result = await remoteGit(revision.worktreePath, credentials.provider, credentials.token,
    'ls-remote', '--heads', '--', credentials.cloneURL, ref)
  if (!result) return null
  const [head, remoteRef, ...extra] = result.split(/\s+/)
  if (remoteRef !== ref || extra.length || !sha.safeParse(head).success) throw conflict('Remote branch identity could not be verified.')
  return head!
}

export async function verifyPublicationTarget(revision: PublicationRevision, credentials: PublicationCredentials, targetBranch: string) {
  if (!await remoteHead(revision, credentials, targetBranch))
    throw conflict('Pinned Publication target branch no longer exists. Resolve it explicitly on the Git host; Studio will not retarget this Thread.')
}

export async function verifyRemoteBranch(revision: PublicationRevision, credentials: PublicationCredentials, head: string) {
  const remote = await remoteHead(revision, credentials)
  if (remote && remote !== head && !await git(revision.worktreePath, 'merge-base', '--is-ancestor', remote, head).then(() => true, () => false))
    throw conflict('Remote Publication branch diverged. Studio will never force-push.')
  return remote
}

export async function pushPublication(revision: PublicationRevision, credentials: PublicationCredentials, head: string) {
  await assertClean(revision, head)
  const remote = await verifyRemoteBranch(revision, credentials, head)
  if (remote !== head) {
    // A normal fast-forward push also rejects divergence arising after inspection.
    await remoteGit(revision.worktreePath, credentials.provider, credentials.token,
      'push', '--', credentials.cloneURL, head + ':refs/heads/' + revision.remoteBranch)
  }
  if (await remoteHead(revision, credentials) !== head) throw conflict('Remote push outcome is uncertain; refresh and retry.')
  await git(revision.worktreePath, 'update-ref', 'refs/remotes/origin/' + revision.remoteBranch, head)
}
