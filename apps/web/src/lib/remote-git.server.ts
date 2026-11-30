import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { authError } from './session.server'
import type { GitProvider } from './auth-config'
const exec = promisify(execFile)
function transportEnv(kind: GitProvider, token: string): NodeJS.ProcessEnv {
  // Disable ambient credential helpers, URL rewrites, hooks and tracing.
  // Neither the URL nor the command-line arguments contain the OAuth token.
  return {
    PATH: process.env.PATH, HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '4',
    GIT_CONFIG_KEY_0: 'http.extraHeader',
    GIT_CONFIG_VALUE_0: 'Authorization: Basic ' + Buffer.from((kind === 'github' ? 'x-access-token' : 'oauth2') + ':' + token).toString('base64'),
    GIT_CONFIG_KEY_1: 'credential.helper', GIT_CONFIG_VALUE_1: '',
    GIT_CONFIG_KEY_2: 'http.followRedirects', GIT_CONFIG_VALUE_2: 'false',
    GIT_CONFIG_KEY_3: 'core.hooksPath', GIT_CONFIG_VALUE_3: '/dev/null',
  }
}
export async function remoteGit(cwd: string, kind: GitProvider, token: string, ...args: string[]) {
  try {
    return (await exec('git', args, { cwd, env: transportEnv(kind, token), timeout: 120000, maxBuffer: 8 * 1024 * 1024 })).stdout.trim()
  } catch { throw authError(409, 'Remote Git operation failed. Verify repository access or reconnect your Git account.') }
}

/** Only trusted, operation-scoped transport can obtain promised objects.
 * Observe actual staged disk growth while Git runs and kill its process group
 * (including index-pack and HTTP helper) on failure. Never surface raw stderr. */
async function checkedTransport(cwd: string, kind: GitProvider, token: string,
  check: () => Promise<void>, args: string[], maxFileBytes?: number) {
  await check()
  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    const gitArgs = ['-c', 'protocol.version=2', '-c', 'fetch.unpackLimit=0', ...args]
    // Bound a single pack file even between periodic aggregate quota checks.
    const child = spawn(maxFileBytes === undefined ? 'git' : 'prlimit', maxFileBytes === undefined ? gitArgs :
      ['--fsize=' + maxFileBytes + ':' + maxFileBytes, '--', 'git', ...gitArgs], {
      cwd, env: { ...transportEnv(kind, token), GIT_TRACE_PACKET: '1' },
      detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let failure: unknown
    const stop = (error: unknown) => {
      failure ??= error
      if (child.pid) { try { process.kill(-child.pid, 'SIGKILL') } catch { /* already exited */ } }
    }
    let bytes = 0
    const stdout: Buffer[] = [], stderr: Buffer[] = []
    const append = (target: Buffer[], chunk: Buffer) => {
      if ((bytes += chunk.length) > 16 * 1024 * 1024) stop(authError(413, 'Git transport output exceeds limit.'))
      else target.push(chunk)
    }
    child.stdout.on('data', chunk => append(stdout, chunk))
    child.stderr.on('data', chunk => append(stderr, chunk))
    let checking: Promise<void> | undefined
    const monitor = setInterval(() => {
      checking ??= check().catch(stop).finally(() => { checking = undefined })
    }, 100)
    const timeout = setTimeout(() => stop(authError(409, 'Remote Git operation timed out.')), 120_000)
    child.once('error', stop)
    child.once('close', (code, signal) => {
      clearInterval(monitor); clearTimeout(timeout)
      void (async () => {
        await checking
        if (failure) throw failure
        if (code !== 0 && (signal === 'SIGXFSZ' || /file size limit|file too large|SIGXFSZ|signal 25/i.test(Buffer.concat(stderr).toString('utf8')))) throw authError(413, 'Git transfer exceeded file quota.')
        await check()
        if (code !== 0) throw authError(409, 'Remote Git operation failed. Verify repository access, partial clone support or reconnect your Git account.')
        return { stdout: Buffer.concat(stdout).toString('utf8').trim(), stderr: Buffer.concat(stderr).toString('utf8') }
      })().then(resolve, reject)
    })
  })
}

export async function requirePartialClone(cwd: string, kind: GitProvider, token: string, url: string) {
  const { stderr } = await checkedTransport(cwd, kind, token, async () => {}, ['ls-remote', '--', url])
  // Protocol v2 advertises filter as a fetch capability before any object pack
  // is requested. An unsupported server must not receive a clone request.
  if (!/packet:.*< fetch=[^\r\n]*\bfilter\b/.test(stderr))
    throw authError(409, 'Remote Git server does not advertise partial clone filtering.')
}

export async function partialRemoteGit(cwd: string, kind: GitProvider, token: string,
  check: () => Promise<void>, maxFileBytes: number, ...args: string[]) {
  const { stdout, stderr } = await checkedTransport(cwd, kind, token, check, args, maxFileBytes)
  if (/filtering not recognized|filtering not supported|server does not support filter/i.test(stderr))
    throw authError(409, 'Remote Git server did not honor partial clone filtering.')
  return stdout
}
