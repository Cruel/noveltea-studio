import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readAuthConfig } from '../src/lib/auth-config'
import { applyStudioEnvFile } from '../src/db/options'
import { readStudioGitIdentity } from '@noveltea/engine'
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

test('shared repo-root .env with Compose secrets works for local and embedded OAuth dev', () => {
  const dotenv = [
    'NOVELTEA_SKILLS_DIR=/opt/skills',
    'NOVELTEA_CLI_DIR=/opt/cli',
    'NT_DOCKER_SOCKET=/run/user/1000/docker.sock',
    'BETTER_AUTH_URL=' + env.BETTER_AUTH_URL,
    'BETTER_AUTH_SECRET=' + env.BETTER_AUTH_SECRET,
    'GITHUB_CLIENT_ID=gh-id',
    'GITHUB_CLIENT_SECRET=gh-secret',
    'GITLAB_CLIENT_ID=',
    'GITLAB_CLIENT_SECRET=',
    'NT_AGENT_RPC_TOKEN=' + 'r'.repeat(64),
    'NT_PI_CREDENTIAL_KEY=' + env.NT_PI_CREDENTIAL_KEY,
    'NT_INIT_MANAGED=1',
    'NT_SANDBOX_IMAGE=custom:tag',
    'POSTGRES_PASSWORD=pg-admin',
    'STUDIO_POSTGRES_PASSWORD=pg-app',
    'STUDIO_CONTROLLER_PASSWORD=pg-controller',
  ].join('\n')

  // Local mode: ignores Compose-only vars and blank placeholders
  const localEnv: NodeJS.ProcessEnv = { NOVELTEA_SKILLS_DIR: '/from-shell' }
  applyStudioEnvFile(dotenv, localEnv)
  assert.equal(localEnv.NOVELTEA_SKILLS_DIR, '/from-shell')
  assert.equal(localEnv.NT_AGENT_RPC_TOKEN, undefined)
  assert.equal(localEnv.NT_INIT_MANAGED, undefined)
  assert.equal(localEnv.NT_SANDBOX_IMAGE, undefined)
  assert.equal(localEnv.POSTGRES_PASSWORD, undefined)
  assert.equal(localEnv.GITLAB_CLIENT_ID, undefined)
  assert.equal(readAuthConfig(localEnv, '127.0.0.1').mode, 'local')

  // Embedded OAuth dev: uses BETTER_AUTH_* + provider + NT_PI_CREDENTIAL_KEY without tripping split checks
  const oauthEnv: NodeJS.ProcessEnv = { STUDIO_AUTH_MODE: 'oauth' }
  applyStudioEnvFile(dotenv, oauthEnv)
  const oauth = readAuthConfig(oauthEnv, '127.0.0.1')
  assert.equal(oauth.mode, 'oauth')
  if (oauth.mode === 'oauth') assert.deepEqual(Object.keys(oauth.providers), ['github'])
})

test('self-hosted Git endpoints are validated consistently on web and worker', async () => {
  const { readGitHostOptions, readAgentWorkerConfig } = await import('../src/lib/auth-config')
  const endpoints = { GITHUB_API_URL: 'https://git.example/api/v3/', GITHUB_GIT_URL: 'https://git.example/',
    GITLAB_API_URL: 'http://127.0.0.1:5432/api/v4', GITLAB_GIT_URL: 'http://127.0.0.1:5432' }
  assert.deepEqual(readGitHostOptions(endpoints), {
    github: { apiURL: 'https://git.example/api/v3', gitURL: 'https://git.example' },
    gitlab: { apiURL: 'http://127.0.0.1:5432/api/v4', gitURL: 'http://127.0.0.1:5432' },
  })
  assert.deepEqual(readGitHostOptions({ GITHUB_API_URL: '' }), { github: {}, gitlab: {} })
  const worker = { STUDIO_AUTH_MODE: 'oauth', NT_PI_CREDENTIAL_KEY: env.NT_PI_CREDENTIAL_KEY, NT_AGENT_RPC_TOKEN: 'r'.repeat(48) }
  for (const value of ['file:///tmp/repo', 'http://remote.example', 'https://user:password@git.example', 'https://git.example/?token=x', 'https://git.example/#fragment', 'not a URL']) {
    const bad = { GITHUB_GIT_URL: value }
    assert.throws(() => readAuthConfig({ ...env, ...bad }), /GITHUB_GIT_URL/)
    assert.throws(() => readAgentWorkerConfig({ ...worker, ...bad }), /GITHUB_GIT_URL/)
  }
})


test('Studio commit identity defaults, explicit overrides and invalid configuration', () => {
  assert.deepEqual(readStudioGitIdentity({}), { name: 'NovelTea Studio', email: 'studio@noveltea.dev' })
  const configured: NodeJS.ProcessEnv = { STUDIO_GIT_AUTHOR_NAME: 'Shell Studio' }
  applyStudioEnvFile('STUDIO_GIT_AUTHOR_NAME="File Studio"\nSTUDIO_GIT_AUTHOR_EMAIL=author@example.test', configured)
  assert.deepEqual(readStudioGitIdentity(configured), { name: 'Shell Studio', email: 'author@example.test' })
  for (const [key, value] of [['STUDIO_GIT_AUTHOR_NAME', ''], ['STUDIO_GIT_AUTHOR_NAME', 'Bad <name>'], ['STUDIO_GIT_AUTHOR_EMAIL', ''], ['STUDIO_GIT_AUTHOR_EMAIL', 'not-an-email']] as const) {
    const invalid: NodeJS.ProcessEnv = {}
    applyStudioEnvFile(key + '=' + JSON.stringify(value), invalid)
    assert.throws(() => readStudioGitIdentity(invalid), new RegExp(key))
  }
})
