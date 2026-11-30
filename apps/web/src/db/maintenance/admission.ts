import { constants, closeSync, lstatSync, openSync, realpathSync } from 'node:fs'
import { spawnSync, execFileSync } from 'node:child_process'
import { dirname, isAbsolute } from 'node:path'

/** flock locks an inherited open file description. The lock remains held
 * by this Node process even after the short-lived flock subprocess exits. */
export async function withMaintenanceLocks<T>(paths: readonly string[], run: () => Promise<T>) {
  const locks: number[] = []
  try {
    for (const path of [...new Set(paths)]) {
      if (!isAbsolute(path) || realpathSync(dirname(path)) !== dirname(path)) throw new Error('Noncanonical maintenance lock')
      const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
      locks.push(fd)
      const stat = lstatSync(path)
      if (!stat.isFile() || stat.mode & 0o022) throw new Error('Unsafe maintenance lock file')
      const result = spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] })
      if (result.error || result.status !== 0) throw new Error('Maintenance admission or controller lifecycle lock is held')
    }
    return await run()
  } finally { for (const fd of locks.reverse()) closeSync(fd) }
}

export function assertNoOpenFiles(roots: readonly string[]) {
  for (const root of [...new Set(roots)]) {
    const result = spawnSync('lsof', ['-nP', '-t', '+D', root], { encoding: 'utf8', timeout: 120_000, maxBuffer: 8 * 1024 * 1024 })
    if (result.error || ![0, 1].includes(result.status ?? -1)) throw new Error('Unable to verify open storage handles')
    if (result.stdout.trim().split(/\s+/).some(pid => pid && pid !== String(process.pid)) || result.stderr.trim()) throw new Error('Storage has open handles or could not be fully inspected')
  }
}
export function assertComposeStopped(namespace: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(namespace)) throw new Error('Invalid Compose namespace')
  const services = execFileSync('docker', ['ps', '--filter', 'label=com.docker.compose.project=' + namespace,
    '--format', '{{.Label "com.docker.compose.service"}}'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
  if (services.some(service => !['postgres', 'maintenance'].includes(service)) ||
    services.filter(service => service === 'maintenance').length > 1)
    throw new Error('Compose writers/controller have not stopped')
  const sandboxes = execFileSync('docker', ['ps', '-a', '--filter', 'label=noveltea.studio.sandbox=' + namespace,
    '--format', '{{.ID}}'], { encoding: 'utf8' }).trim()
  if (sandboxes) throw new Error('Sandbox containers or retained leases still exist')
}
