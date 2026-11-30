import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initializeFreshGeneration } from '../src/db/fresh-generation'
import { openSchemaConnection } from '../src/db/kysely-connection'
import { assertLocalStorageReady, assertControllerStorageReady, assertWorkerStorageReady, assertWebStorageReady } from '../src/db/storage-readiness'
import { readCompleteGeneration } from '../src/db/storage-generation'
import { createControllerServer, SandboxController } from '../src/lib/sandbox-controller.server'
import type { StudioDb } from '../src/db/studio-db'

test('fresh runtime initializes matching receipts and refuses incomplete or mismatched generations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'studio-runtime-gen-'))
  const data = join(root, 'data'), workspace = join(root, 'workspace'), journal = join(data, 'migrations', 'journal.json')
  const options = { backend: 'sqlite' as const, path: join(data, 'studio.sqlite') }
  try {
    await initializeFreshGeneration(options, data, workspace, journal)
    const generation = await readCompleteGeneration(journal)
    const connection = openSchemaConnection<StudioDb>(options)
    try {
      assert.deepEqual(await assertLocalStorageReady(connection.db, journal, workspace, options, data), generation)
      const controllerCheck = () => assertControllerStorageReady(connection.db, journal, workspace)
      const workerCheck = () => assertWorkerStorageReady(connection.db, journal, workspace, options, data, controllerCheck)
      assert.deepEqual(await assertWebStorageReady(connection.db, journal, workerCheck), generation)
      const controller = new SandboxController(async () => { throw new Error('Unexpected mount') },
        { async create() {}, async execute() {}, async remove() {}, async list() { return [] } })
      const token = 'x'.repeat(64)
      const server = createControllerServer(controller, token, controllerCheck)
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      try {
        const address = server.address()
        assert.ok(address && typeof address !== 'string')
        const health = () => fetch('http://127.0.0.1:' + address.port + '/health', { headers: { Authorization: 'Bearer ' + token } })
        assert.deepEqual((await (await health()).json()).generation, generation)
        const bytes = await readFile(join(workspace, 'storage-generation.json'))
        await writeFile(join(workspace, 'storage-generation.json'), JSON.stringify({ version: 1, ...generation, generationId: 'other' }))
        assert.equal((await health()).status, 503)
        await assert.rejects(assertWebStorageReady(connection.db, journal, workerCheck), /mismatch/)
        await writeFile(join(workspace, 'storage-generation.json'), bytes)
        assert.equal((await health()).status, 200)
        const journalBytes = await readFile(journal)
        await writeFile(journal, JSON.stringify({ ...JSON.parse(journalBytes.toString()), phase: 'ACTIVATING' }))
        assert.equal((await health()).status, 503)
        await writeFile(journal, journalBytes)
      } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
    } finally { await connection.shared.close() }
    await assert.rejects(initializeFreshGeneration(options, data, workspace, journal), /Existing generation/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('missing journal never initializes over existing data', async () => {
  const root = await mkdtemp(join(tmpdir(), 'studio-runtime-existing-'))
  const data = join(root, 'data'), workspace = join(root, 'workspace')
  try {
    await mkdir(workspace)
    await writeFile(join(workspace, 'private-object'), 'retain')
    await assert.rejects(initializeFreshGeneration({ backend: 'sqlite', path: join(data, 'studio.sqlite') }, data, workspace, join(data, 'migrations', 'journal.json')), /Existing storage/)
    assert.equal(await readFile(join(workspace, 'private-object'), 'utf8'), 'retain')
  } finally { await rm(root, { recursive: true, force: true }) }
})
