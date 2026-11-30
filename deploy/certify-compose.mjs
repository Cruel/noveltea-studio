import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir, homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const configOnly = process.argv.includes('--config-only')
const runtimeOnly = process.argv.includes('--runtime-only')
if (!configOnly && process.env.NT_DOCKER_TEST !== '1') throw new Error('Set NT_DOCKER_TEST=1 to run real Compose certification.')
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dir = mkdtempSync(join(tmpdir(), 'studio-compose-cert-'))
const project = 'studio-cert-' + randomBytes(5).toString('hex')
const envFile = join(dir, 'compose.env')
const overlay = join(dir, 'cert-postgres.yaml')
const sandboxImage = 'noveltea-studio-sandbox:' + project
const hex = () => randomBytes(32).toString('hex')
const port = await new Promise((yes, no) => {
  const server = createServer()
  server.on('error', no)
  server.listen(0, '127.0.0.1', () => {
    const port = server.address().port
    server.close(() => yes(port))
  })
})
const socket = process.env.NT_DOCKER_SOCKET ? 'unix://' + process.env.NT_DOCKER_SOCKET : process.env.DOCKER_HOST ?? execFileSync('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], { encoding: 'utf8' }).trim()
assert.ok(socket.startsWith('unix://'), 'Certification requires a local rootless Docker socket.')
const skills = process.env.NOVELTEA_SKILLS_DIR ?? join(homedir(), 'dev/noveltea-skills/skills')
const cli = process.env.NOVELTEA_CLI_DIR ?? dirname(realpathSync(execFileSync('which', ['noveltea'], { encoding: 'utf8' }).trim()))
const fixture = {
  NOVELTEA_SKILLS_DIR: realpathSync(skills),
  NOVELTEA_CLI_DIR: realpathSync(cli),
  NT_DOCKER_SOCKET: socket.slice(7),
  NT_AGENT_RPC_TOKEN: hex(),
  NT_PI_CREDENTIAL_KEY: randomBytes(32).toString('base64'),
  NT_GIT_CREDENTIAL_KEY: randomBytes(32).toString('base64'),
  GITHUB_GIT_OAUTH_CLIENT_ID: 'offline-independent-certification',
  GITHUB_GIT_OAUTH_CLIENT_SECRET: hex(),
  GITLAB_GIT_OAUTH_CLIENT_ID: '',
  GITLAB_GIT_OAUTH_CLIENT_SECRET: '',
  BETTER_AUTH_URL: 'http://127.0.0.1:' + port,
  BETTER_AUTH_SECRET: hex(),
  GITHUB_CLIENT_ID: 'offline-certification',
  GITHUB_CLIENT_SECRET: hex(),
  GITLAB_CLIENT_ID: '',
  GITLAB_CLIENT_SECRET: '',
  STUDIO_BIND_ADDRESS: '127.0.0.1',
  STUDIO_PORT: String(port),
  POSTGRES_PASSWORD: hex(),
  STUDIO_POSTGRES_PASSWORD: hex(),
  STUDIO_CONTROLLER_PASSWORD: hex(),
  NT_SANDBOX_IMAGE: sandboxImage,
}
writeFileSync(envFile, Object.entries(fixture).map(([name, value]) => name + '=' + JSON.stringify(value)).join('\n') + '\n', { mode: 0o600 })
writeFileSync(overlay, 'services:\n  postgres:\n    networks: [database, certification]\n    ports:\n      - "127.0.0.1::5432"\nnetworks:\n  certification: {}\n')
const env = { ...process.env }
for (const name of [...Object.keys(fixture), ...Object.keys(env).filter(k => k.startsWith('COMPOSE_')),
  'DATABASE_URL', 'NT_TEST_PG_URL', 'NT_INIT_MANAGED', 'NT_REQUIRE_SANDBOX_TOOLS', 'NT_AGENT_RPC_URL'])
  delete env[name]
const base = ['compose', '--env-file', envFile, '--project-name', project, '-f', join(root, 'compose.yaml')]
const postgres = ['-f', join(root, 'compose.postgres.yaml'), '-f', overlay]
const argsFor = (pg, args) => [...base, ...(pg ? postgres : []), ...args]
const capture = (pg, args) => execFileSync('docker', argsFor(pg, args), { cwd: root, env, encoding: 'utf8' }).trim()
const run = (pg, args, extraEnv = {}) => {
  execFileSync('docker', argsFor(pg, args), { cwd: root, env: { ...env, ...extraEnv }, stdio: 'inherit' })
}
const names = ['BETTER_AUTH_SECRET', 'GITHUB_CLIENT_SECRET', 'GITLAB_CLIENT_SECRET', 'NT_PI_CREDENTIAL_KEY', 'NT_AGENT_RPC_TOKEN',
  'POSTGRES_PASSWORD', 'STUDIO_POSTGRES_PASSWORD', 'STUDIO_CONTROLLER_PASSWORD']
function checkConfig(pg) {
  const { services } = JSON.parse(execFileSync('docker',
    [...base, ...(pg ? postgres.slice(0, 2) : []), 'config', '--format', 'json'],
    { cwd: root, env, encoding: 'utf8' }))
  for (const [name, service] of Object.entries(services)) {
    assert.ok(!service.env_file, name + ' must not load the whole .env')
    const permitted = name === 'web' ? names.slice(0, 3).concat('NT_AGENT_RPC_TOKEN')
      : name === 'agent' ? ['NT_AGENT_RPC_TOKEN', 'NT_PI_CREDENTIAL_KEY']
      : name === 'postgres' ? names.slice(5) : []
    const independentNames = ['NT_GIT_CREDENTIAL_KEY', 'GITHUB_GIT_OAUTH_CLIENT_ID', 'GITHUB_GIT_OAUTH_CLIENT_SECRET', 'GITLAB_GIT_OAUTH_CLIENT_ID', 'GITLAB_GIT_OAUTH_CLIENT_SECRET']
    for (const key of independentNames) assert.equal(key in (service.environment ?? {}), name === 'web', name + ': ' + key)
    for (const key of names) if (!permitted.includes(key)) assert.ok(!(key in (service.environment ?? {})), name + ' holds ' + key)
  }
  assert.ok(!services['sandbox-image'].profiles?.length, 'Sandbox must be included in ordinary Compose builds')
  assert.equal(services['sandbox-image'].build.target, 'sandbox')
  assert.equal(services['sandbox-image'].network_mode, 'none')
  assert.deepEqual(services['sandbox-image'].command, ['true'])
  assert.ok(!services['sandbox-image'].volumes?.length)
  assert.equal(services.controller.depends_on['sandbox-image'].condition, 'service_completed_successfully')
  assert.equal(services.controller.depends_on['sandbox-image'].restart, true)
  assert.equal(services.agent.depends_on.controller.restart, true)
  assert.equal(services.controller.environment.NT_SANDBOX_IMAGE, services['sandbox-image'].image)
  assert.equal(services.agent.environment.NT_REQUIRE_SANDBOX_TOOLS, '1')
  assert.equal(services.web.environment.NT_AGENT_RPC_TOKEN, services.agent.environment.NT_AGENT_RPC_TOKEN)
  for (const name of ['web', 'agent', 'controller']) assert.equal(services[name].environment.NT_INIT_MANAGED, '1')
  const mounts = name => (services[name].volumes ?? []).map(v => v.target).sort()
  assert.deepEqual(mounts('web'), pg ? ['/maintenance'] : ['/data', '/maintenance'])
  assert.deepEqual(mounts('agent'), ['/cache', '/data', '/maintenance', '/opt/noveltea-skills', '/run/noveltea'])
  assert.deepEqual(mounts('controller'), pg ? ['/cache', '/maintenance', '/run/docker.sock', '/run/noveltea'] : ['/cache', '/data', '/maintenance', '/run/docker.sock', '/run/noveltea'])
  for (const name of ['agent', 'controller', 'init', 'sandbox-image', ...(pg ? ['postgres'] : [])]) assert.ok(!services[name].ports?.length, name + ' has a published port')
  for (const name of ['web', 'agent', 'controller'])
    assert.equal(services[name].volumes.find(v => v.target === '/maintenance').read_only, true)
  assert.equal(services.controller.volumes.find(v => v.target === '/cache').read_only, true)
  if (pg) {
    assert.equal(new URL(services.controller.environment.DATABASE_URL).username, 'studio_controller')
    assert.equal(new URL(services.agent.environment.DATABASE_URL).username, 'studio_app')
    assert.equal(services.web.environment.DATABASE_URL, services.agent.environment.DATABASE_URL)
  }
}
function rejectUninitialized(pg, service) {
  const args = ['run', '--rm', '--no-deps', '-e', 'STUDIO_DATA_DIR=/uninitialized']
  const failureEnv = { ...env }
  if (pg) {
    args.push('-e', 'DATABASE_URL')
    const url = new URL('postgres://studio_app:' + fixture.STUDIO_POSTGRES_PASSWORD + '@postgres:5432/studio')
    url.searchParams.set('options', '-c search_path=missing_schema')
    failureEnv.DATABASE_URL = url.toString()
  }
  const result = spawnSync('docker', argsFor(pg, [...args, service]), {
    cwd: root, env: failureEnv, encoding: 'utf8', timeout: 30_000,
  })
  assert.ok(!result.error && result.status !== null && result.status !== 0, service + ' did not fail closed on unmigrated schema')
  assert.match(result.stdout + result.stderr, service === 'agent' ? /Agent worker startup failed/ : /database|kysely_migration/i,
    service + ' did not reach its schema startup gate')
}
const privilegeProbe = `
  import assert from 'node:assert/strict';
  import { Pool } from 'pg';
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    assert.equal((await pool.query('select current_user')).rows[0].current_user, 'studio_controller');
    await pool.query('select owner_id, id, story_id, worktree_path, archived_at from threads limit 1');
    await pool.query('select owner_id, id, repository_id, story_subdir, archived_at from stories limit 1');
    await pool.query('select owner_id, id, source_kind, archived_at from repositories limit 1');
    await pool.query('select singleton, generation_id, manifest_sha256, schema_version, created_at from studio_storage_generation limit 1');
    for (const table of ['threads', 'stories', 'repositories', 'git_connections', 'repository_bootstrap_intents', 'pi_credentials', 'users', 'accounts', 'sessions', 'verifications', 'owner_settings', 'publications', 'rate_limits', 'thread_messages', 'thread_steering', 'kysely_migration', 'kysely_migration_lock', 'studio_checkpoints.checkpoints'])
      await assert.rejects(pool.query('select * from ' + table + ' limit 0'), error => error.code === '42501');
    await assert.rejects(pool.query('delete from threads where false'), error => error.code === '42501');
    await assert.rejects(pool.query('create table public.forbidden (id integer)'), error => error.code === '42501');
    console.log('PostgreSQL controller column-scoped grants and write denial verified.');
  } finally { await pool.end(); }
`
function checkRunning(pg) {
  run(pg, ['exec', '-T', 'web', 'node', '-e', `
    const a=require('node:assert/strict'),fs=require('node:fs'),cp=require('node:child_process');
    for(const x of ['git','noveltea','docker']) a.notEqual(cp.spawnSync('sh',['-c','command -v "$1"','sh',x]).status,0);
    for(const x of ['/app/.env','/cache','/run/noveltea']) a.ok(!fs.existsSync(x));
    a.ok(!process.env.NT_PI_CREDENTIAL_KEY);
  `])
  run(pg, ['exec', '-T', 'agent', 'node', '--import', 'tsx', 'test/compose-probe.ts'])
  for (const service of ['web', 'agent']) rejectUninitialized(pg, service)
  if (pg) run(true, ['exec', '-T', 'controller', 'node', '--input-type=module', '-e', privilegeProbe])
}

if (configOnly) {
  try {
    checkConfig(false)
    checkConfig(true)
    console.log('SQLite and PostgreSQL Compose configuration verified (daemon not required).')
  } finally { rmSync(dir, { recursive: true, force: true }) }
  process.exit(0)
}

let pg = false
let started = false
try {
  assert.match(execFileSync('docker', ['info', '--format', '{{json .SecurityOptions}}'], { encoding: 'utf8' }), /rootless/)
  checkConfig(false)
  checkConfig(true)
  started = true
  run(false, ['up', '--build', '-d', '--wait', '--wait-timeout', '120'])
  checkRunning(false)
  run(false, ['up', '--no-build', '-d', '--wait', '--wait-timeout', '120'])
  run(false, ['down', '--volumes'])
  pg = true
  run(true, ['up', '--no-build', '-d', '--wait', '--wait-timeout', '120'])
  checkRunning(true)
  const address = capture(true, ['port', 'postgres', '5432'])
  if (runtimeOnly) {
    console.log('SQLite and PostgreSQL Compose runtime probes passed; host tests must be certified separately.')
  } else {
    // Maintenance tests create and restore whole disposable databases and test
    // roles. Use the isolated fixture administrator, never the deployed app's
    // least-privilege credentials or an externally configured database.
    const url = 'postgres://postgres:' + fixture.POSTGRES_PASSWORD + '@' + address + '/postgres'
    const testEnv = { ...env, DATABASE_URL: url, NT_CERT_PG_URL: url, NT_TEST_PG_URL: url, NT_TEST_PG_ROLE_GRANTS: '1', NT_DOCKER_TEST: '1', NT_SANDBOX_TEST_IMAGE: sandboxImage,
      NOVELTEA_SKILLS_DIR: fixture.NOVELTEA_SKILLS_DIR, PATH: fixture.NOVELTEA_CLI_DIR + ':' + env.PATH }
    // sandbox-controller.test.ts checks actual mount destinations, sibling
    // repos, traversal, egress, concurrent lenses and writer teardown.
    for (const args of [['check'], ['--filter', '@noveltea/studio', 'typegen:check'], ['--filter', '@noveltea/studio', 'schema:parity']])
      execFileSync('pnpm', args, { cwd: root, env: testEnv, stdio: 'inherit' })
    console.log('SQLite and PostgreSQL Compose + full rootless Docker certification passed.')
  }
} finally {
  try { if (started) run(pg, ['down', '--volumes', '--remove-orphans']) }
  finally {
    // Only remove certification-owned images. Never prune shared host resources.
    if (started) for (const image of [sandboxImage, ...['web', 'agent', 'controller', 'init'].map(role => project + '-' + role)])
      spawnSync('docker', ['image', 'rm', image], { stdio: 'ignore' })
    rmSync(dir, { recursive: true, force: true })
  }
}
