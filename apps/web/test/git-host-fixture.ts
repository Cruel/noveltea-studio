import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { GitHubHostingProvider, GitLabHostingProvider } from '../src/lib/git-hosting.server'

const git = async (cwd: string, ...args: string[]) => (await promisify(execFile)('git', args, { cwd })).stdout.trim()
const commit = async (cwd: string) => {
  await git(cwd, 'add', '.')
  await git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@local.invalid', 'commit', '-m', 'Change')
  return git(cwd, 'rev-parse', 'HEAD')
}
export async function gitHostFixture(httpGit = false, storyFiles?: Record<string, string>, localReviewURL = false, earlierCommits = 0) {
  const dir = await mkdtemp(join(tmpdir(), 'studio-remote-'))
  const origin = join(dir, 'origin')
  const source = join(dir, 'source')
  const workspace = join(dir, 'workspace')
  await mkdir(join(origin, 'org'), { recursive: true })
  await mkdir(join(source, 'story'), { recursive: true })
  await git(source, 'init', '-b', 'main')
  for (const [name, content] of Object.entries(storyFiles ?? { 'record.md': 'initial' })) {
    const file = join(source, 'story', name)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, content)
  }
  const firstSha = await commit(source)
  for (let i = 0; i < earlierCommits; i++) await git(source, '-c', 'user.name=Test', '-c', 'user.email=test@local.invalid', 'commit', '--allow-empty', '-m', 'Earlier revision ' + i)
  const bare = join(origin, 'org', 'repo.git')
  await git(origin, 'clone', '--bare', source, bare)
  await git(bare, 'config', 'uploadpack.allowFilter', 'true')
  await git(bare, 'config', 'uploadpack.allowAnySHA1InWant', 'true')
  if (httpGit) await git(bare, 'config', 'http.receivepack', 'true')
  const token = 'sensitive-token-test'
  const requests: string[] = []
  const gitAuth: string[] = []
  // Count response bodies at the smart-HTTP boundary, not filesystem sizes.
  const transfers: { service: string; bytes: number }[] = []
  let denyGit = false
  let pushFault: "lost" | "refused" | "race" | undefined
  let fullName = 'org/repo'
  let defaultBranch = 'main'
  const reviews = new Map<string, { number: number; branch: string; target: string; open: boolean; draft: boolean; merged?: boolean }>()
  let createCount = 0
  let loseCreateResponse = false
  let pauseLookup: (() => Promise<void>) | undefined
  let apiURL: string
  const server = createServer((req, res) => {
    requests.push(req.url!)
    if (req.url!.startsWith('/git/')) {
      const url = new URL(req.url!, 'http://localhost')
      const auth = req.headers.authorization ?? ''
      if (denyGit || !['x-access-token', 'oauth2'].some(user => auth === 'Basic ' + Buffer.from(user + ':' + token).toString('base64'))) {
        res.writeHead(401); res.end('provider-private-token=' + token); return
      }
      gitAuth.push(Buffer.from(auth.slice(6), 'base64').toString().split(':')[0]!)
      const prefix = '/git/' + fullName + '.git'
      if (!url.pathname.startsWith(prefix + '/')) { res.writeHead(404); res.end(); return }
      const fault = req.method === 'POST' && url.pathname.endsWith('/git-receive-pack') ? pushFault : undefined
      if (fault) pushFault = undefined
      if (fault === 'refused') { req.resume(); res.writeHead(403); res.end(); return }
      const start = () => {
        const child = spawn('git', ['http-backend'], { env: { PATH: process.env.PATH, GIT_PROJECT_ROOT: origin,
          GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: '/org/repo.git' + url.pathname.slice(prefix.length), QUERY_STRING: url.search.slice(1),
          REQUEST_METHOD: req.method, CONTENT_TYPE: req.headers['content-type'], CONTENT_LENGTH: req.headers['content-length'],
          HTTP_GIT_PROTOCOL: String(req.headers['git-protocol'] ?? '') }, stdio: ['pipe', 'pipe', 'ignore'] })
        req.pipe(child.stdin)
        const chunks: Buffer[] = []
        child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
        child.on('close', code => {
          if (code) { res.writeHead(500); res.end(); return }
          if (fault === 'lost') { denyGit = true; res.destroy(); return }
          const bytes = Buffer.concat(chunks)
          const split = bytes.indexOf('\r\n\r\n')
          if (split < 0) { res.writeHead(500); res.end(); return }
          for (const line of bytes.subarray(0, split).toString().split('\r\n')) {
            const colon = line.indexOf(':')
            if (colon < 0) continue
            const key = line.slice(0, colon), value = line.slice(colon + 1).trim()
            if (key.toLowerCase() === 'status') res.statusCode = Number(value.split(' ')[0])
            else res.setHeader(key, value)
          }
          const body = bytes.subarray(split + 4)
          if (req.method === 'POST') transfers.push({ service: url.pathname.split('/').at(-1)!, bytes: body.length })
          res.end(body)
        })
      }
      if (fault === 'race') void git(bare, 'update-ref', 'refs/heads/main', firstSha).then(start, () => { res.writeHead(500); res.end() })
      else start()
      return
    }
    if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401); res.end(); return }
    const requestedPath = new URL(req.url!, 'http://localhost').pathname
    const path = requestedPath.startsWith('/repos/' + fullName + '/')
      ? requestedPath.replace('/repos/' + fullName + '/', '/repos/org/repo/') : requestedPath
    if (fullName !== 'org/repo' && requestedPath.startsWith('/repos/org/repo/')) { res.writeHead(404); res.end(); return }
    const githubRef = path === '/repos/org/repo/git/ref/heads/' + encodeURIComponent(defaultBranch)
    const githubCommit = /^\/repos\/org\/repo\/git\/commits\/([a-f0-9]{40})$/.exec(path)
    const githubTree = /^\/repos\/org\/repo\/git\/trees\/([a-f0-9]{40})$/.exec(path)
    const gitlabBranch = path === '/api/v4/projects/10/repository/branches/' + encodeURIComponent(defaultBranch)
    const gitlabTree = path === '/api/v4/projects/10/repository/tree'
    if (githubRef || githubCommit || githubTree || gitlabBranch || gitlabTree) {
      void (async () => {
        const query = new URL(req.url!, 'http://localhost').searchParams
        const sha = await git(bare, 'rev-parse', 'refs/heads/' + defaultBranch)
        let result: unknown
        if (githubRef) result = { ref: 'refs/heads/' + defaultBranch, object: { type: 'commit', sha } }
        else if (githubCommit) result = { sha: githubCommit[1], tree: { sha: await git(bare, 'rev-parse', githubCommit[1] + '^{tree}') } }
        else if (gitlabBranch) result = { name: defaultBranch, commit: { id: sha } }
        else {
          const ref = githubTree?.[1] ?? query.get('ref')
          if (!ref || !/^[a-f0-9]{40}$/.test(ref)) throw new Error('Missing immutable revision')
          const prefix = gitlabTree ? query.get('path') ?? '' : ''
          const object = prefix ? ref + ':' + prefix : ref
          const recursive = githubTree ? query.get('recursive') === '1' : query.get('recursive') === 'true'
          const raw = await git(bare, 'ls-tree', '-z', ...(recursive ? ['-r', '-t'] : []), object)
          const entries = raw.split('\0').filter(Boolean).map(row => {
            const match = /^(\d+) (\w+) ([a-f0-9]+)\t(.*)$/s.exec(row)
            assert.ok(match)
            return { mode: match[1], type: match[2], path: prefix ? prefix + '/' + match[4] : match[4], sha: match[3], id: match[3] }
          })
          if (githubTree) result = { sha: ref, truncated: false, tree: entries }
          else {
            const page = Number(query.get('page')), perPage = Number(query.get('per_page'))
            assert.ok(Number.isSafeInteger(page) && page > 0 && perPage === 100)
            result = entries.slice((page - 1) * perPage, page * perPage)
            res.setHeader('x-next-page', page * perPage < entries.length ? String(page + 1) : '')
          }
        }
        res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(result))
      })().catch(() => { res.writeHead(404); res.end() })
      return
    }
    const reviewAPI = /^(\/repos\/org\/repo\/pulls|\/api\/v4\/projects\/10\/merge_requests)(?:\/(\d+))?$/.exec(path)
    if (reviewAPI) {
      void (async () => {
        if (pauseLookup) { const pause = pauseLookup; pauseLookup = undefined; await pause() }
        const kind = path.startsWith('/repos') ? 'github' : 'gitlab'
        const url = new URL(req.url!, 'http://localhost')
        const body = req.method === 'POST' ? JSON.parse(await new Promise<string>(resolve => {
          let raw = ''; req.on('data', chunk => raw += chunk); req.on('end', () => resolve(raw))
        })) : null
        const branch = body ? (kind === 'github' ? body.head : body.source_branch) :
          (kind === 'github' ? url.searchParams.get('head')?.split(':').at(-1) : url.searchParams.get('source_branch'))
        const existing = [...reviews.values()].filter(r => r.branch === branch || r.number === Number(reviewAPI[2]))
        if (body) {
          if (existing.length) { res.writeHead(422); res.end(); return }
          assert.equal(kind === 'github' ? body.draft : body.title.startsWith('Draft:'), true)
          const r = { number: ++createCount, branch, target: kind === 'github' ? body.base : body.target_branch, open: true, draft: true }
          reviews.set(kind + ':' + branch, r)
          existing.push(r)
          if (loseCreateResponse) { loseCreateResponse = false; res.destroy(); return }
        }
        const records = await Promise.all(existing.map(async r => {
          const sha = await git(bare, 'rev-parse', 'refs/heads/' + r.branch)
          return kind === 'github' ? { number: r.number, html_url: (localReviewURL ? apiURL + '/git' : 'https://github.com') + '/' + fullName + '/pull/' + r.number, state: r.open ? 'open' : 'closed', merged: r.merged ?? false, draft: r.draft,
            head: { ref: r.branch, sha, repo: { id: 10 } }, base: { ref: r.target, repo: { id: 10 } } }
            : { iid: r.number, web_url: (localReviewURL ? apiURL + '/git' : 'https://gitlab.com') + '/' + fullName + '/-/merge_requests/' + r.number, state: r.merged ? 'merged' : r.open ? 'opened' : 'closed', draft: r.draft,
              source_branch: r.branch, target_branch: r.target, source_project_id: 10, target_project_id: 10, sha }
        }))
        if (reviewAPI[2] && !records.length) { res.writeHead(404); res.end(); return }
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify(body || reviewAPI[2] ? records[0] : records))
      })().catch(() => { res.writeHead(500); res.end() })
      return
    }
    const body = path === '/user/installations' ? { total_count: 3, installations: [
      { id: 1, permissions: { contents: 'write', pull_requests: 'write' } }, { id: 2, permissions: { contents: 'read' } }, { id: 3, permissions: { contents: 'write', pull_requests: 'read' } },
    ] } : path === '/user/installations/1/repositories' ? { total_count: 2, repositories: [
      { id: 10, full_name: fullName, default_branch: defaultBranch, permissions: { push: true } },
      { id: 11, full_name: 'org/no-push', default_branch: 'main', permissions: { push: false } },
    ] } : path === '/repositories/10' ? { id: 10, full_name: fullName, default_branch: defaultBranch, permissions: { push: true } }
    : path === '/repositories/11' ? { id: 11, full_name: 'org/no-push', default_branch: 'main', permissions: { push: false } }
    : path === '/api/v4/projects/10' ? { id: 10, path_with_namespace: fullName, default_branch: defaultBranch, permissions: { project_access: { access_level: 30 } } }
    : path === '/api/v4/projects/11' ? { id: 11, path_with_namespace: 'org/archived', default_branch: 'main', archived: true, permissions: { project_access: { access_level: 30 } } }
    : path === '/api/v4/projects/12' ? { id: 12, path_with_namespace: 'org/reporter', default_branch: 'main', permissions: { project_access: { access_level: 20 } } }
    : path === '/api/v4/projects' ? [
      { id: 10, path_with_namespace: fullName, default_branch: defaultBranch },
      { id: 11, path_with_namespace: 'org/archived', default_branch: 'main', archived: true },
    ] : undefined
    if (!body) { res.writeHead(404); res.end(); return }
    res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  apiURL = 'http://127.0.0.1:' + addr.port
  const gitURL = httpGit ? apiURL + '/git' : pathToFileURL(origin).href
  const providers = { github: new GitHubHostingProvider({ apiURL, gitURL, ...(localReviewURL ? { reviewURL: gitURL } : {}) }),
    gitlab: new GitLabHostingProvider({ apiURL: apiURL + '/api/v4', gitURL, ...(localReviewURL ? { reviewURL: gitURL } : {}) }) }
  return { dir, source, bare, workspace, token, apiURL, gitURL, providers, firstSha, requests, gitAuth, transfers, reviews, get createCount() { return createCount }, loseCreateResponse() { loseCreateResponse = true },
    setDefaultBranch(branch: string) { defaultBranch = branch }, renameRepository(name: string) { fullName = name },
    holdReviewLookup() {
      let started!: () => void, release!: () => void
      const ready = new Promise<void>(resolve => { started = resolve })
      const gate = new Promise<void>(resolve => { release = resolve })
      pauseLookup = () => { started(); return gate }
      return { ready, release }
    }, denyGit() { denyGit = true }, allowGit() { denyGit = false },
    faultNextPush(fault: 'lost' | 'refused' | 'race') { pushFault = fault },
    async close() { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(dir, { recursive: true, force: true }) } }
}
