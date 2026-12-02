import { readStudioGitIdentity, StudioGitIdentityError } from '@noveltea/engine'
import { lstat, readFile } from 'node:fs/promises'
import { request } from 'node:http'
import { databaseOptions, loadStudioEnv, studioDataDir, studioWorkspaceDir } from '../db/options'
import { maintenanceJournalPath } from '../db/storage-generation'
import { assertWorkerStorageReady, assertLocalStorageReady } from '../db/storage-readiness'
import type { StorageGeneration } from '../db/migrations/cutover'
import { openRuntimeDatabase } from '../db/migrations'
import { readAgentWorkerConfig } from './auth-config'
import { createEmbeddedServices } from './worker-services.server'
import { createAgentWorkerServer } from './agent-worker-rpc.server'

async function checkSandbox() {
  if (process.env.NT_REQUIRE_SANDBOX_TOOLS !== '1') throw new Error('Sandbox controller required')
  const tokenFile = process.env.NT_SANDBOX_TOKEN_FILE!
  const info = await lstat(tokenFile)
  if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error('Sandbox token file must be private and regular.')
  const token = (await readFile(tokenFile, 'utf8')).trim()
  if (token.length < 48) throw new Error('Invalid sandbox token.')
  return new Promise<StorageGeneration>((resolve, reject) => {
    const req = request({ socketPath: process.env.NT_SANDBOX_SOCKET, path: '/health',
      headers: { Authorization: 'Bearer ' + token }, timeout: 5000 }, res => {
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', chunk => { if ((size += chunk.length) > 4096) req.destroy(new Error('Invalid controller response')); else chunks.push(chunk) })
      res.on('error', reject)
      res.on('end', () => {
        try {
          if (res.statusCode !== 200) throw new Error('Sandbox controller not ready.')
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')).generation)
        } catch (error) { reject(error) }
      })
    })
    req.on('error', reject)
    req.on('timeout', () => req.destroy(new Error('Sandbox controller timed out.')))
    req.end()
  })
}

async function main() {
  loadStudioEnv('agent-worker')
  readStudioGitIdentity()
  const options = databaseOptions()
  const { token } = readAgentWorkerConfig()
  const port = Number(process.env.NT_AGENT_RPC_PORT ?? 3001)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid agent worker port.')
  const connection = await openRuntimeDatabase(options)
  try {
    const verify = () => process.env.NT_REQUIRE_SANDBOX_TOOLS === '1'
      ? assertWorkerStorageReady(connection.db, maintenanceJournalPath(), studioWorkspaceDir(), options, studioDataDir(), checkSandbox)
      : assertLocalStorageReady(connection.db, maintenanceJournalPath(), studioWorkspaceDir(), options, studioDataDir())
    await verify()
    const services = await createEmbeddedServices(connection, options, 'oauth')
    await services.turns.recoverInterruptedThreads()
    const server = createAgentWorkerServer({ ...services, vault: services.vault! }, token, undefined, verify)
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, process.env.NT_AGENT_RPC_HOST ?? '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    console.log('Agent worker ready.')
    for (const signal of ['SIGINT', 'SIGTERM'] as const)
      process.once(signal, () => { server.closeAllConnections(); server.close(() => process.exit(0)) })
  } catch (error) { await connection.shared.close(); throw error }
}
main().catch(error => { console.error(error instanceof StudioGitIdentityError ? error.message : 'Agent worker startup failed. Verify role configuration and dependencies.'); process.exit(1) })
