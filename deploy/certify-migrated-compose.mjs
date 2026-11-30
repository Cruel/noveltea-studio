// Certify actual migrated runtime volumes, not a fresh-schema approximation.
// All state, credentials, provider traffic and the test-only release are disposable.
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID, randomBytes } from 'node:crypto'
import { mkdtempSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

if (process.env.NT_DOCKER_TEST !== '1') throw new Error('Set NT_DOCKER_TEST=1 for disposable migrated Compose certification.')
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
assert.match(execFileSync('docker', ['info', '--format', '{{json .SecurityOptions}}'], { encoding: 'utf8' }), /rootless/)
const socket = (process.env.DOCKER_HOST ?? execFileSync('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], { encoding: 'utf8' }).trim()).replace(/^unix:\/\//, '')
assert.ok(socket.startsWith('/'))
const skills = realpathSync(process.env.NOVELTEA_SKILLS_DIR ?? join(homedir(), 'dev/noveltea-skills/skills'))
const cli = realpathSync(process.env.NOVELTEA_CLI_DIR ?? dirname(realpathSync(execFileSync('which', ['noveltea'], { encoding: 'utf8' }).trim())))
const env = { ...process.env }
for (const name of Object.keys(env)) if (name.startsWith('COMPOSE_')) delete env[name]
const suffix = randomUUID().slice(0, 8)
const image = 'noveltea-migrated-cert:' + suffix
const tags = Object.fromEntries(['web', 'agent', 'init', 'controller', 'sandbox-image'].map(role => [role, 'nt63-cert-' + suffix + '-' + role + ':local']))
const hex = () => randomBytes(32).toString('hex')
try {
  execFileSync('docker', ['build', '--target', 'maintenance', '-f', 'deploy/Dockerfile', '-t', image, '.'], { cwd: root, env, stdio: 'inherit' })
  let built = false
  for (const pg of [false, true]) {
    const project = 'nt63cert-' + randomUUID().slice(0, 8)
    const dir = mkdtempSync(join(tmpdir(), 'nt63-compose-'))
    const config = { designRevision: '165291b', generationId: project, observedAt: '2026-11-30T00:00:00.000Z',
      paths: { data: '/data', workspace: '/cache', dataStage: '/data/migrations/stage', gitStage: '/cache/.cutover-stage',
        backup: '/offline/backup', manifestPath: '/offline/manifest.json', journalPath: '/maintenance/journal.json', configuration: ['/offline/compose.env'] },
      deployment: { kind: 'compose', namespace: project, lifecycleLock: '/run/noveltea/controller.lock' },
      database: pg ? { backend: 'postgres', sourceUrlEnv: 'DATABASE_URL', adminUrlEnv: 'NT_MAINTENANCE_ADMIN_URL', storagePath: '/postgres-storage', grantController: true } : { backend: 'sqlite' },
      decisions: { selectedAccounts: [], publicationTargets: [] } }
    const values = { NOVELTEA_SKILLS_DIR: skills, NOVELTEA_CLI_DIR: cli, NT_DOCKER_SOCKET: socket, NT_MAINTENANCE_DIR: dir,
      NT_AGENT_RPC_TOKEN: hex(), NT_PI_CREDENTIAL_KEY: randomBytes(32).toString('base64'), NT_GIT_CREDENTIAL_KEY: randomBytes(32).toString('base64'),
      BETTER_AUTH_URL: 'http://localhost:3000', BETTER_AUTH_SECRET: hex(), STUDIO_BIND_ADDRESS: '127.0.0.1', STUDIO_PORT: '0',
      GITHUB_CLIENT_ID: 'offline-cert', GITHUB_CLIENT_SECRET: hex(), GITHUB_GIT_OAUTH_CLIENT_ID: 'offline-git-cert', GITHUB_GIT_OAUTH_CLIENT_SECRET: hex(),
      GITLAB_CLIENT_ID: '', GITLAB_CLIENT_SECRET: '', GITLAB_GIT_OAUTH_CLIENT_ID: '', GITLAB_GIT_OAUTH_CLIENT_SECRET: '',
      POSTGRES_PASSWORD: hex(), STUDIO_POSTGRES_PASSWORD: hex(), STUDIO_CONTROLLER_PASSWORD: hex(), NT_SANDBOX_IMAGE: tags['sandbox-image'] }
    for (const k of Object.keys(values)) delete env[k]
    writeFileSync(join(dir, 'compose.env'), Object.entries(values).map(([k,v]) => k + '=' + v).join('\n') + '\n', { mode: 0o600 })
    writeFileSync(join(dir, 'config.json'), JSON.stringify(config), { mode: 0o600 })
    writeFileSync(join(dir, 'overlay.yaml'), 'services:\n  maintenance:\n    image: ' + image + '\n    pull_policy: never\n' +
      Object.entries(tags).map(([role, tag]) => '  ' + role + ':\n    image: ' + tag + '\n').join(''))
    const base = ['compose', '--env-file', join(dir, 'compose.env'), '-p', project, '-f', join(root, 'compose.yaml'),
      ...(pg ? ['-f', join(root, 'compose.postgres.yaml')] : []), '-f', join(dir, 'overlay.yaml'), '--profile', 'maintenance']
    const run = (...args) => execFileSync('docker', [...base, ...args], { cwd: root, env, encoding: 'utf8', stdio: ['ignore','pipe','inherit'] }).trim()
    const maint = (command, ...args) => run('run', '--rm', '--no-deps', 'maintenance', command, '/offline/config.json', '--offline-confirmed', ...args)
    const script = source => run('run', '--rm', '--no-deps', '--entrypoint', 'node', 'maintenance', '--import', 'tsx', '--input-type=module', '-e', source)
    try {
      console.log('Migrated Compose certification:', pg ? 'PostgreSQL' : 'SQLite', project)
      if (!built) { console.log(run('build', ...Object.keys(tags))); built = true }
      if (pg) run('up', '-d', '--wait', 'postgres')
      // Mount only the two fixture sources into the disposable seed container.
      console.log(run('run', '--rm', '--no-deps', '-e', 'NT_REQUIRE_SANDBOX_TOOLS=0', '-e', 'NT_COMPOSE_CONTROLLER_GRANT=1', '-e', 'PI_OFFLINE=1',
        '-v', join(root, 'apps/web/test/migrated-compose-seed.ts') + ':/app/apps/web/test/migrated-compose-seed.ts:ro',
        '-v', join(root, 'apps/web/test/local-model-fixture.ts') + ':/app/apps/web/test/local-model-fixture.ts:ro',
        '--entrypoint', 'node', 'agent', '--import', 'tsx', 'test/migrated-compose-seed.ts'))
      const prepared = maint('prepare')
      const digest = prepared.match(/[a-f0-9]{64}$/)?.[0]
      assert.ok(digest); console.log(prepared)
      for (const step of ['stage','activate','verify','align-sparse']) console.log(maint(step, digest))
      // Prove init refuses the real migrated stores while the journal is closed.
      const blocked = spawnSync('docker', [...base, 'run', '--rm', '--no-deps', 'init'], { cwd: root, env, encoding: 'utf8', timeout: 30000 })
      assert.equal(blocked.error, undefined); assert.notEqual(blocked.status, 0)
      assert.match(blocked.stdout + blocked.stderr, /not COMPLETE/)
      console.log('Migrated init correctly refused non-COMPLETE generation.')
      // Test-only approval, isolated fixture volumes. No production release command.
      console.log(script("import assert from 'node:assert/strict'; import {readMaintenanceJournal,readCompleteGeneration} from './src/db/storage-generation.ts';import {writeMaintenanceEvidence} from './src/db/maintenance/evidence.ts'; const p='/maintenance/journal.json', j=await readMaintenanceJournal(p);assert.ok(j.steps.VERIFIED&&j.steps.SPARSE_ALIGNED);await assert.rejects(readCompleteGeneration(p));await writeMaintenanceEvidence(p,{...j,phase:'COMPLETE'},0o640,true);console.log('Disposable verified generation released for runtime probe.')"))
      if (pg) run('exec', '-T', 'postgres', 'psql', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', 'ALTER DATABASE studio ALLOW_CONNECTIONS true')
      console.log(run('up', '--no-build', '-d', '--wait', '--wait-timeout', '120', 'web'))
      console.log(run('exec', '-T', '-e', 'NT_CERT_MIGRATED=1', 'agent', 'node', '--import', 'tsx', 'test/compose-probe.ts'))
      console.log(run('exec', '-T', 'agent', 'node', '--import', 'tsx', 'test/compose-probe.ts'))
      console.log(run('up', '--no-build', '-d', '--wait', '--wait-timeout', '120', 'web'))
      console.log((pg ? 'PostgreSQL' : 'SQLite') + ' migrated Compose runtime and sandbox passed.')
    } finally {
      try { run('down', '-v', '--remove-orphans') }
      finally { rmSync(dir, { recursive: true, force: true }) }
    }
  }
} finally {
  for (const tag of [image, ...Object.values(tags)]) spawnSync('docker', ['image', 'rm', tag], { stdio: 'ignore' })
}
