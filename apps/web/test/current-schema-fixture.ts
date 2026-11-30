import type { DatabaseOptions } from '../src/db/kysely-connection'
import { openCutoverSchemaForVerification } from '../src/db/migrations/cutover'
import type { StudioDb } from '../src/db/studio-db'
import type { SharedDatabase } from '../src/db/kysely-connection'
import type { Kysely } from 'kysely'
export async function openCurrentTestDatabase(options: DatabaseOptions): Promise<{ db: Kysely<StudioDb>; shared: SharedDatabase<StudioDb> }> {
  return openCutoverSchemaForVerification(options)
}

import { initializeFreshGeneration } from '../src/db/fresh-generation'
import { openSchemaConnection } from '../src/db/kysely-connection'
import { assertLocalStorageReady } from '../src/db/storage-readiness'
import { join } from 'node:path'
export async function openCurrentDeployment(data: string, workspace: string) {
  const options = { backend: 'sqlite' as const, path: join(data, 'studio.sqlite') }
  const journal = join(data, 'migrations', 'journal.json')
  await initializeFreshGeneration(options, data, workspace, journal)
  const db = openSchemaConnection<StudioDb>(options)
  return { ...db, verify: () => assertLocalStorageReady(db.db, journal, workspace, options, data) }
}

/** Fake provider grants are explicit persisted connections, never implicit
 * provider-wide authorization. Actual tokens are injected by GitHosting. */
export async function seedGitConnections(db: Kysely<StudioDb>, ownerId: string) {
  const now = new Date().toISOString()
  for (const provider of ['github', 'gitlab']) await db.insertInto('gitConnections').values({
    id: ownerId + '-' + provider, ownerId, provider, providerAccountId: ownerId,
    authorizationSource: 'independent', state: 'connected', displayIdentity: null, loginAccountId: null,
    ciphertext: 'fixture-only', accessExpiresAt: null, refreshExpiresAt: null, revision: 0,
    refreshLeaseId: null, refreshLeaseExpiresAt: null, createdAt: now, updatedAt: now,
  }).execute()
}
