import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readAuthConfig } from '../src/lib/auth-config'
const env = { STUDIO_AUTH_MODE: 'oauth', BETTER_AUTH_URL: 'https://studio.example', BETTER_AUTH_SECRET: 'x'.repeat(32),
  GITHUB_CLIENT_ID: 'id', GITHUB_CLIENT_SECRET: 'secret', NT_PI_CREDENTIAL_KEY: Buffer.alloc(32, 1).toString('base64') }
test('local mode is loopback-only', () => {
  assert.equal(readAuthConfig({}, '127.0.0.1').mode, 'local')
  assert.throws(() => readAuthConfig({}, '0.0.0.0'), /loopback/)
  assert.throws(() => readAuthConfig({ STUDIO_AUTH_MODE: 'invalid' }))
})
test('OAuth boot rejects incomplete configuration and enables only configured providers', () => {
  const config = readAuthConfig(env, '0.0.0.0')
  assert.equal(config.mode, 'oauth')
  if (config.mode === 'oauth') assert.deepEqual(Object.keys(config.providers), ['github'])
  const compose = readAuthConfig({ ...env, GITLAB_CLIENT_ID: '', GITLAB_CLIENT_SECRET: '' }, '0.0.0.0')
  if (compose.mode === 'oauth') assert.deepEqual(Object.keys(compose.providers), ['github'])
  const proxied = readAuthConfig({ ...env, STUDIO_TRUSTED_IP_HEADERS: 'X-Real-IP, x-forwarded-for', STUDIO_TRUSTED_PROXIES: '127.0.0.1, 10.0.0.0/8' }, '0.0.0.0')
  if (proxied.mode === 'oauth') assert.deepEqual(proxied.ipAddress, { ipAddressHeaders: ['x-real-ip', 'x-forwarded-for'], trustedProxies: ['127.0.0.1', '10.0.0.0/8'] })
  for (const change of [{ BETTER_AUTH_URL: 'http://studio.example' }, { BETTER_AUTH_SECRET: 'weak' },
    { GITLAB_CLIENT_ID: 'partial' }, { NT_PI_CREDENTIAL_KEY: 'bad' }, { GITHUB_CLIENT_SECRET: undefined },
    { STUDIO_TRUSTED_IP_HEADERS: 'bad header!' }, { STUDIO_TRUSTED_PROXIES: 'not-an-ip' }, { STUDIO_TRUSTED_PROXIES: '127.0.0.1/33' }]) {
    assert.throws(() => readAuthConfig({ ...env, ...change }))
  }
})

test('split web requires an authenticated internal URL and no worker credential key', () => {
  const split = { ...env, NT_PI_CREDENTIAL_KEY: undefined, NT_AGENT_RPC_URL: 'http://agent-worker:3001', NT_AGENT_RPC_TOKEN: 'r'.repeat(48) }
  assert.equal(readAuthConfig(split, '0.0.0.0').mode, 'oauth')
  for (const change of [{ NT_AGENT_RPC_TOKEN: undefined }, { NT_AGENT_RPC_URL: 'file:///tmp/socket' },
    { NT_PI_CREDENTIAL_KEY: env.NT_PI_CREDENTIAL_KEY }]) {
    assert.throws(() => readAuthConfig({ ...split, ...change }, '0.0.0.0'))
  }
})

test('worker requires only its own secrets and rejects web credentials', async () => {
  const { readAgentWorkerConfig } = await import('../src/lib/auth-config')
  const worker = { STUDIO_AUTH_MODE: 'oauth', NT_PI_CREDENTIAL_KEY: env.NT_PI_CREDENTIAL_KEY, NT_AGENT_RPC_TOKEN: 'r'.repeat(48) }
  assert.equal(readAgentWorkerConfig(worker).token, worker.NT_AGENT_RPC_TOKEN)
  for (const change of [{ NT_PI_CREDENTIAL_KEY: undefined }, { NT_AGENT_RPC_TOKEN: undefined },
    { BETTER_AUTH_SECRET: env.BETTER_AUTH_SECRET }, { GITHUB_CLIENT_SECRET: 'secret' },
    { NT_REQUIRE_SANDBOX_TOOLS: '1' }, { NT_REQUIRE_SANDBOX_TOOLS: 'true' }, { STUDIO_AUTH_MODE: 'local' }]) {
    assert.throws(() => readAgentWorkerConfig({ ...worker, ...change }))
  }
})
