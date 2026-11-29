import { lstat, readFile } from 'node:fs/promises'
import { request } from 'node:http'
import { databaseOptions, loadStudioEnv } from '../db/options'
import { openMigratedDatabase } from '../db/migrations'
import { readAgentWorkerConfig } from './auth-config'
import { createEmbeddedServices } from './worker-services.server'
import { createAgentWorkerServer } from './agent-worker-rpc.server'

async function checkSandbox() {
  if (process.env.NT_REQUIRE_SANDBOX_TOOLS !== '1') return
  const tokenFile = process.env.NT_SANDBOX_TOKEN_FILE!
  const info = await lstat(tokenFile)
  if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error('Sandbox token file must be private and regular.')
  const token = (await readFile(tokenFile, 'utf8')).trim()
  if (token.length < 48) throw new Error('Invalid sandbox token.')
  await new Promise<void>((resolve, reject) => {
    const req = request({ socketPath: process.env.NT_SANDBOX_SOCKET, path: '/health',
      headers: { Authorization: 'Bearer ' + token }, timeout: 5000 }, res => {
      res.resume()
      res.on('end', () => res.statusCode === 200 ? resolve() : reject(new Error('Sandbox controller not ready.')))
    })
    req.on('error', reject)
    req.on('timeout', () => req.destroy(new Error('Sandbox controller timed out.')))
    req.end()
  })
}

async function main() {
  loadStudioEnv('agent-worker')
  const options = databaseOptions()
  const { token } = readAgentWorkerConfig()
  const port = Number(process.env.NT_AGENT_RPC_PORT ?? 3001)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid agent worker port.')
  await checkSandbox()
  const connection = await openMigratedDatabase(options)
  try {
    const services = await createEmbeddedServices(connection, options, 'oauth')
    await services.turns.recoverInterruptedThreads()
    const server = createAgentWorkerServer({ ...services, vault: services.vault! }, token)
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
main().catch(() => { console.error('Agent worker startup failed. Verify role configuration and dependencies.'); process.exit(1) })
