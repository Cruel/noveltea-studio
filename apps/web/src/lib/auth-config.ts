import { isIP } from 'node:net'
import { isAbsolute } from 'node:path'

export type GitProvider = 'github' | 'gitlab'
export type GitHostOptions = { apiURL?: string; gitURL?: string }
export type OAuthCredentials = { clientId: string; clientSecret: string }
export type TrustedIpConfig = { ipAddressHeaders?: string[]; trustedProxies?: string[] }
export type AuthConfig = { mode: 'local' } | {
  mode: 'oauth'; baseURL: string; secret: string; providers: Partial<Record<GitProvider, OAuthCredentials>>; ipAddress?: TrustedIpConfig; gitHosts?: Record<GitProvider, GitHostOptions>
}

function loopback(host: string) {
  return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host.toLowerCase())
}

/** Administrator-controlled REST and HTTPS Git bases; never accept credentials or redirects in URLs. */
export function readGitHostOptions(env: NodeJS.ProcessEnv = process.env): Record<GitProvider, GitHostOptions> {
  function endpoint(name: string) {
    const raw = env[name]
    if (!raw) return undefined
    let url: URL
    try { url = new URL(raw) } catch { throw new Error(name + ' must be an HTTPS base or loopback HTTP base') }
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback(url.hostname))) ||
        url.username || url.password || url.search || url.hash || raw !== raw.trim() || raw.includes('\\'))
      throw new Error(name + ' must be an HTTPS base or loopback HTTP base without credentials, query or fragment')
    return url.origin + url.pathname.replace(/\/+$/, '')
  }
  function options(kind: string): GitHostOptions {
    const apiURL = endpoint(kind + '_API_URL'), gitURL = endpoint(kind + '_GIT_URL')
    return { ...(apiURL ? { apiURL } : {}), ...(gitURL ? { gitURL } : {}) }
  }
  return { github: options('GITHUB'), gitlab: options('GITLAB') }
}

function parseTrustedIpConfig(env: NodeJS.ProcessEnv): TrustedIpConfig | undefined {
  const split = (raw?: string) => (raw ?? '').split(',').map(s => s.trim()).filter(Boolean)
  const headers = split(env.STUDIO_TRUSTED_IP_HEADERS).map(h => h.toLowerCase())
  for (const header of headers) {
    if (!/^[a-z0-9-]+$/.test(header)) throw new Error('Invalid STUDIO_TRUSTED_IP_HEADERS entry: ' + header)
  }
  const proxies = split(env.STUDIO_TRUSTED_PROXIES)
  for (const entry of proxies) {
    const [ip, prefix, ...extra] = entry.split('/')
    const family = isIP(ip ?? '')
    if (!family || extra.length) throw new Error('Invalid STUDIO_TRUSTED_PROXIES entry: ' + entry)
    if (prefix !== undefined) {
      const bits = Number(prefix)
      const max = family === 4 ? 32 : 128
      if (!/^\d+$/.test(prefix) || bits < 0 || bits > max) throw new Error('Invalid STUDIO_TRUSTED_PROXIES entry: ' + entry)
    }
  }
  if (!headers.length && !proxies.length) return undefined
  return { ...(headers.length ? { ipAddressHeaders: headers } : {}), ...(proxies.length ? { trustedProxies: proxies } : {}) }
}

export function readAuthConfig(env: NodeJS.ProcessEnv = process.env, host = env.NITRO_HOST ?? env.HOST ?? '127.0.0.1'): AuthConfig {
  const mode = env.STUDIO_AUTH_MODE ?? 'local'
  if (mode === 'local') {
    if (env.NT_AGENT_RPC_URL !== undefined || env.NT_AGENT_RPC_TOKEN !== undefined) throw new Error('Split mode requires OAuth')
    if (!loopback(host) || env.NITRO_UNIX_SOCKET) throw new Error('Local Studio authentication requires a loopback listener')
    return { mode }
  }
  if (mode !== 'oauth') throw new Error('Invalid STUDIO_AUTH_MODE')
  const url = new URL(env.BETTER_AUTH_URL ?? '')
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback(url.hostname))) ||
      url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw new Error('BETTER_AUTH_URL must be an HTTPS origin or loopback HTTP origin')
  }
  const secret = env.BETTER_AUTH_SECRET ?? ''
  if (secret.trim().length < 32) throw new Error('BETTER_AUTH_SECRET must contain at least 32 characters')
  const providers: Partial<Record<GitProvider, OAuthCredentials>> = {}
  for (const provider of ['github', 'gitlab'] as const) {
    const clientId = env[provider.toUpperCase() + '_CLIENT_ID']
    const clientSecret = env[provider.toUpperCase() + '_CLIENT_SECRET']
    if (clientId || clientSecret) {
      if (!clientId?.trim() || !clientSecret?.trim()) throw new Error('Incomplete OAuth credentials for ' + provider)
      providers[provider] = { clientId, clientSecret }
    }
  }
  if (!Object.keys(providers).length) throw new Error('At least one OAuth provider is required')
  if (env.NT_AGENT_RPC_URL !== undefined || env.NT_AGENT_RPC_TOKEN !== undefined) {
    readAgentRpcConfig(env)
    if (env.NT_PI_CREDENTIAL_KEY) throw new Error('Split web must not hold NT_PI_CREDENTIAL_KEY')
  } else requirePiKey(env)
  const gitHosts = readGitHostOptions(env)
  const ipAddress = parseTrustedIpConfig(env)
  return { mode, baseURL: url.origin, secret, providers, gitHosts, ...(ipAddress ? { ipAddress } : {}) }
}


function requirePiKey(env: NodeJS.ProcessEnv) {
  const key = env.NT_PI_CREDENTIAL_KEY ?? ''
  if (!/^[A-Za-z0-9+/]{43}=$/.test(key) || Buffer.from(key, 'base64').toString('base64') !== key)
    throw new Error('NT_PI_CREDENTIAL_KEY must be a base64-encoded 32-byte key')
}
function rpcToken(env: NodeJS.ProcessEnv) {
  const token = env.NT_AGENT_RPC_TOKEN ?? ''
  if (!/^[!-~]{32,}$/.test(token)) throw new Error('NT_AGENT_RPC_TOKEN must contain at least 32 non-whitespace characters')
  return token
}
export function readAgentRpcConfig(env: NodeJS.ProcessEnv = process.env) {
  const token = rpcToken(env)
  const url = new URL(env.NT_AGENT_RPC_URL ?? '')
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw new Error('NT_AGENT_RPC_URL must be an HTTP(S) origin')
  return { url: url.origin, token }
}
export function readAgentWorkerConfig(env: NodeJS.ProcessEnv = process.env) {
  if (env.STUDIO_AUTH_MODE !== 'oauth') throw new Error('agent-worker requires OAuth mode')
  for (const name of ['BETTER_AUTH_SECRET', 'GITHUB_CLIENT_SECRET', 'GITLAB_CLIENT_SECRET', 'GITHUB_CLIENT_ID', 'GITLAB_CLIENT_ID', 'NT_AGENT_RPC_URL', 'NT_GIT_CREDENTIAL_KEY', 'GITHUB_GIT_OAUTH_CLIENT_ID', 'GITHUB_GIT_OAUTH_CLIENT_SECRET', 'GITLAB_GIT_OAUTH_CLIENT_ID', 'GITLAB_GIT_OAUTH_CLIENT_SECRET'])
    if (env[name]) throw new Error('agent-worker must not hold ' + name)
  requirePiKey(env)
  const token = rpcToken(env)
  if (env.NT_REQUIRE_SANDBOX_TOOLS !== undefined && !['0', '1'].includes(env.NT_REQUIRE_SANDBOX_TOOLS))
    throw new Error('NT_REQUIRE_SANDBOX_TOOLS must be 0 or 1')
  if (env.NT_REQUIRE_SANDBOX_TOOLS === '1' && (!isAbsolute(env.NT_SANDBOX_SOCKET ?? '') || !isAbsolute(env.NT_SANDBOX_TOKEN_FILE ?? '')))
    throw new Error('Required sandbox socket and token file must be absolute')
  readGitHostOptions(env)
  return { token }
}
