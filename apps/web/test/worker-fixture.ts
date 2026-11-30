import type { AddressInfo } from 'node:net'
import { createAgentWorkerServer, type WorkerServices } from '../src/lib/agent-worker-rpc.server'
import { AgentRpcClient, remoteWorkerClients } from '../src/lib/remote-turn-service.server'
import { defaultGitProvider, GitHosting } from '../src/lib/git-hosting.server'

export async function workerFixture(services: WorkerServices, hosting = new GitHosting({}, async () => { throw new Error('Unexpected Git access') }), providerFor = defaultGitProvider, verify?: () => Promise<import('../src/db/migrations/cutover').StorageGeneration>) {
  const token = 'test-worker-rpc-token-'.repeat(3)
  const server = createAgentWorkerServer(services, token, providerFor, verify)
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  const rpc = new AgentRpcClient({ url, token })
  return { ...remoteWorkerClients(rpc, services.store, hosting), rpc, url, token,
    async close() { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) } }
}
