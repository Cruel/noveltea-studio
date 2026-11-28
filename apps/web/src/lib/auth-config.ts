export type GitProvider = 'github' | 'gitlab'
export type OAuthCredentials = { clientId: string; clientSecret: string }
export type AuthConfig = { mode: 'local' } | {
  mode: 'oauth'; baseURL: string; secret: string; providers: Partial<Record<GitProvider, OAuthCredentials>>
}

function loopback(host: string) {
  return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(host.toLowerCase())
}

export function readAuthConfig(env: NodeJS.ProcessEnv = process.env, host = env.NITRO_HOST ?? env.HOST ?? '127.0.0.1'): AuthConfig {
  const mode = env.STUDIO_AUTH_MODE ?? 'local'
  if (mode === 'local') {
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
    if (clientId !== undefined || clientSecret !== undefined) {
      if (!clientId?.trim() || !clientSecret?.trim()) throw new Error('Incomplete OAuth credentials for ' + provider)
      providers[provider] = { clientId, clientSecret }
    }
  }
  if (!Object.keys(providers).length) throw new Error('At least one OAuth provider is required')
  // Until the remote worker is implemented, embedded operation must never use host Pi credentials.
  if (!env.NT_AGENT_RPC_URL) {
    const key = env.NT_PI_CREDENTIAL_KEY ?? ''
    if (!/^[A-Za-z0-9+/]{43}=$/.test(key) || Buffer.from(key, 'base64').toString('base64') !== key)
      throw new Error('NT_PI_CREDENTIAL_KEY must be a base64-encoded 32-byte key')
  }
  return { mode, baseURL: url.origin, secret, providers }
}
