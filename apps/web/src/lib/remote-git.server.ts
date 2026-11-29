import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { authError } from './session.server'
import type { GitProvider } from './auth-config'
const exec = promisify(execFile)
export async function remoteGit(cwd: string, kind: GitProvider, token: string, ...args: string[]) {
  // Disable ambient credential helpers, URL rewrites, hooks and tracing.
  // Neither the URL nor the command-line arguments contain the OAuth token.
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '4',
    GIT_CONFIG_KEY_0: 'http.extraHeader',
    GIT_CONFIG_VALUE_0: 'Authorization: Basic ' + Buffer.from((kind === 'github' ? 'x-access-token' : 'oauth2') + ':' + token).toString('base64'),
    GIT_CONFIG_KEY_1: 'credential.helper', GIT_CONFIG_VALUE_1: '',
    GIT_CONFIG_KEY_2: 'http.followRedirects', GIT_CONFIG_VALUE_2: 'false',
    GIT_CONFIG_KEY_3: 'core.hooksPath', GIT_CONFIG_VALUE_3: '/dev/null',
  }
  try {
    return (await exec('git', args, { cwd, env, timeout: 120000, maxBuffer: 8 * 1024 * 1024 })).stdout.trim()
  } catch { throw authError(409, 'Remote Git operation failed. Verify repository access or reconnect your Git account.') }
}
