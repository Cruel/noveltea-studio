import { candidateRoot, gitObjectId, safeTreePath } from './story-discovery'

export type TreeEntry = { path: string; type: string; mode: string; sha?: string; id?: string }
export type TreePage = { body: unknown; next: string | null }
export type TreeRequest = (path: string) => Promise<TreePage>
export type PinnedTree = { commit: string; root: string }
type PendingTree = { path: string; sha: string }
export type TreeScan = {
  roots: Set<string>
  pending: PendingTree[]
  recursive: boolean
  page: number
  seen: Set<string>
  complete: boolean
  blocked: boolean
}
export function newTreeScan(root: string): TreeScan {
  return { roots: new Set(), pending: [{ path: '', sha: root }], recursive: true, page: 1,
    seen: new Set(), complete: false, blocked: false }
}
function invalid(): never { throw new Error('Invalid tree metadata') }
function oid(value: unknown): value is string { return typeof value === 'string' && gitObjectId.test(value) }
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object') invalid()
  return value as Record<string, unknown>
}
export async function pinGithub(get: TreeRequest, base: string, branch: string): Promise<PinnedTree> {
  // The regular commits endpoint can include file patches. Git refs and Git
  // commit objects supply only metadata and bind the tree to an exact revision.
  const { body: refBody } = await get(base + '/git/ref/heads/' + branch.split('/').map(encodeURIComponent).join('/'))
  const ref = record(refBody), object = record(ref.object)
  if (ref.ref !== 'refs/heads/' + branch || object.type !== 'commit' || !oid(object.sha)) invalid()
  const { body } = await get(base + '/git/commits/' + object.sha)
  const data = record(body)
  const root = record(data.tree).sha
  if (data.sha !== object.sha || !oid(root)) invalid()
  return { commit: object.sha, root }
}
export async function pinGitlab(get: TreeRequest, base: string, branch: string): Promise<PinnedTree> {
  const { body } = await get(base + '/repository/branches/' + encodeURIComponent(branch))
  const data = record(body)
  const commit = record(data.commit).id
  if (data.name !== branch || !oid(commit)) invalid()
  return { commit, root: commit }
}
function addRoot(scan: TreeScan, path: string, entry: TreeEntry) {
  const root = candidateRoot(path, entry.mode, entry.type)
  if (root !== undefined) scan.roots.add(root)
}
function parseEntries(value: unknown, idField: 'sha' | 'id'): TreeEntry[] {
  if (!Array.isArray(value)) invalid()
  return value.map(raw => {
    const e = record(raw)
    if (typeof e.path !== 'string' || typeof e.type !== 'string' || typeof e.mode !== 'string' || !oid(e[idField])) invalid()
    return e as TreeEntry
  })
}
// Bounded per interaction. Continuation stays at the same immutable revision.
const REQUESTS_PER_SCAN = 20
const SCAN_WINDOW_MS = 5000
const MAX_TRACKED_PATHS = 200_000
export async function advanceGithub(get: TreeRequest, base: string, scan: TreeScan) {
  if (scan.complete || scan.blocked) return
  const deadline = Date.now() + SCAN_WINDOW_MS
  for (let requests = 0; requests < REQUESTS_PER_SCAN && scan.pending.length && Date.now() < deadline; requests++) {
    const current = scan.pending.at(-1)!
    const { body } = await get(base + '/git/trees/' + current.sha + (scan.recursive ? '?recursive=1' : ''))
    const data = record(body)
    if (data.sha !== current.sha || typeof data.truncated !== 'boolean') invalid()
    const entries = parseEntries(data.tree, 'sha')
    if (scan.recursive && data.truncated) { scan.recursive = false; continue }
    const children: PendingTree[] = []
    const roots = new Set<string>()
    const seen = new Set<string>()
    for (const entry of entries) {
      if (!scan.recursive && entry.path.includes('/')) invalid()
      if (!safeTreePath(entry.path)) continue
      if (seen.has(entry.path)) invalid()
      seen.add(entry.path)
      const path = current.path ? current.path + '/' + entry.path : entry.path
      const root = candidateRoot(path, entry.mode, entry.type)
      if (root !== undefined) roots.add(root)
      if (!scan.recursive && entry.type === 'tree' && entry.mode === '040000') children.push({ path, sha: entry.sha! })
    }
    if (scan.roots.size + roots.size > MAX_TRACKED_PATHS || scan.pending.length + children.length > MAX_TRACKED_PATHS) {
      scan.blocked = true; return
    }
    for (const root of roots) scan.roots.add(root)
    if (data.truncated) { scan.blocked = true; return }
    scan.pending.pop()
    for (const child of children.reverse()) scan.pending.push(child)
  }
  scan.complete = scan.pending.length === 0
}
export async function advanceGitlab(get: TreeRequest, base: string, commit: string, scan: TreeScan) {
  if (scan.complete || scan.blocked) return
  const deadline = Date.now() + SCAN_WINDOW_MS
  for (let requests = 0; requests < REQUESTS_PER_SCAN && Date.now() < deadline; requests++) {
    const query = new URLSearchParams({ ref: commit, recursive: 'true', per_page: '100', page: String(scan.page) })
    const { body, next } = await get(base + '/repository/tree?' + query)
    const entries = parseEntries(body, 'id')
    if (entries.length > 100 || (next && (next !== String(scan.page + 1) || entries.length === 0))) invalid()
    const seen = new Set<string>()
    for (const entry of entries) {
      if (seen.has(entry.path) || scan.seen.has(entry.path)) invalid()
      seen.add(entry.path)
    }
    if (scan.seen.size + seen.size > MAX_TRACKED_PATHS) { scan.blocked = true; return }
    for (const entry of entries) addRoot(scan, entry.path, entry)
    for (const path of seen) scan.seen.add(path)
    // Some installations omit pagination headers; a full page is not proof of completion.
    if (!next && entries.length < 100) { scan.complete = true; return }
    scan.page++
  }
}

// A secondary browser only lists directories. No file bytes or Git commands.
export type DirectoryPage = { directories: string[]; nextPage: number | null; complete: boolean }
function directDirectories(entries: TreeEntry[], prefix: string) {
  const directories = new Set<string>()
  const seen = new Set<string>()
  for (const e of entries) {
    if (seen.has(e.path)) invalid()
    seen.add(e.path)
    if (!safeTreePath(e.path) || e.type !== 'tree' || e.mode !== '040000') continue
    const relative = prefix ? e.path.startsWith(prefix + '/') ? e.path.slice(prefix.length + 1) : '' : e.path
    if (!relative || relative.includes('/')) invalid()
    directories.add(e.path)
  }
  return [...directories].sort()
}
export async function browseGithub(get: TreeRequest, base: string, pin: PinnedTree, path: string): Promise<DirectoryPage> {
  const parts = path ? path.split('/') : []
  if (parts.length >= REQUESTS_PER_SCAN) invalid()
  let sha = pin.root
  const deadline = Date.now() + SCAN_WINDOW_MS
  for (let i = 0; i <= parts.length; i++) {
    if (Date.now() >= deadline) return { directories: [], nextPage: null, complete: false }
    const { body } = await get(base + '/git/trees/' + sha)
    const data = record(body)
    if (data.sha !== sha || typeof data.truncated !== 'boolean') invalid()
    const entries = parseEntries(data.tree, 'sha')
    const directories = directDirectories(entries, '')
    if (i === parts.length) return { directories: directories.map(p => path ? path + '/' + p : p), nextPage: null, complete: !data.truncated }
    const child = entries.find(e => e.path === parts[i] && directories.includes(e.path))
    if (!child) return { directories: [], nextPage: null, complete: false }
    sha = child.sha!
  }
  invalid()
}
export async function browseGitlab(get: TreeRequest, base: string, pin: PinnedTree, path: string, page: number): Promise<DirectoryPage> {
  const query = new URLSearchParams({ ref: pin.commit, recursive: 'false', per_page: '100', page: String(page), ...(path ? { path } : {}) })
  const { body, next } = await get(base + '/repository/tree?' + query)
  const entries = parseEntries(body, 'id')
  if (entries.length > 100 || (next && (next !== String(page + 1) || entries.length === 0))) invalid()
  const nextPage = next || entries.length === 100 ? page + 1 : null
  return { directories: directDirectories(entries, path), nextPage, complete: nextPage === null }
}
