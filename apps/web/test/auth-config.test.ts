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
  for (const change of [{ BETTER_AUTH_URL: 'http://studio.example' }, { BETTER_AUTH_SECRET: 'weak' },
    { GITLAB_CLIENT_ID: 'partial' }, { NT_PI_CREDENTIAL_KEY: 'bad' }, { GITHUB_CLIENT_SECRET: undefined }]) {
    assert.throws(() => readAuthConfig({ ...env, ...change }))
  }
})
