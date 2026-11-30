import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import type { Kysely } from 'kysely'
import { assertAppGeneration, type StorageGeneration } from './migrations/cutover'
import { cutoverSchemaVersion, verifyManifestDigest, type CutoverManifest } from './migrations/cutover-manifest'
import { studioDataDir } from './options'

const sha256 = z.string().regex(/^[a-f0-9]{64}$/)
const opaque = z.string().min(1).max(512).regex(/^[a-zA-Z0-9._:-]+$/)
const storageGeneration = z.strictObject({
  generationId: opaque,
  manifestSha256: sha256,
  schemaVersion: z.literal(cutoverSchemaVersion),
})
const steps = z.strictObject({
  SQL_ACTIVE: sha256.optional(),
  CHECKPOINT_ACTIVE: sha256.optional(),
  STORAGE_ACTIVE: sha256.optional(),
  VERIFIED: sha256.optional(),
  SPARSE_ALIGNED: sha256.optional(),
})
const journalSchema = z.strictObject({
  version: z.literal(1),
  generationId: opaque,
  manifestSha256: sha256.nullable(),
  sourceSchemaHistory: z.array(z.string()),
  sourceSchemaSha256: sha256.nullable(),
  schemaVersion: z.literal(cutoverSchemaVersion),
  planRef: opaque.nullable(),
  planSha256: sha256.nullable(),
  backupRef: opaque.nullable(),
  backupSha256: sha256.nullable(),
  stageSha256: sha256.optional(),
  phase: z.enum(['QUIESCING', 'BACKED_UP', 'STAGED', 'ACTIVATING', 'COMPLETE', 'RESTORED_LEGACY']),
  steps,
})
export type MaintenanceJournal = z.infer<typeof journalSchema>

export function maintenanceJournalPath() {
  return process.env.NT_INIT_MANAGED === '1'
    ? '/maintenance/journal.json'
    : join(studioDataDir(), 'migrations', 'journal.json')
}

async function readProtectedFile(path: string, allowGroupRead: boolean) {
  if (!isAbsolute(path)) throw new Error('Storage evidence path must be absolute')
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.mode & (allowGroupRead ? 0o037 : 0o077))
      throw new Error('Storage evidence must be a protected regular file')
    return await handle.readFile()
  } finally { await handle.close() }
}
export async function readMaintenanceJournal(path: string): Promise<MaintenanceJournal> {
  try { return journalSchema.parse(JSON.parse((await readProtectedFile(path, true)).toString('utf8'))) }
  catch { throw new Error('Missing, unreadable or invalid maintenance journal') }
}
function verifiedFields(journal: MaintenanceJournal) {
  if (!journal.sourceSchemaSha256 || !journal.manifestSha256 || !journal.planRef ||
    !journal.planSha256 || !journal.backupRef || !journal.backupSha256)
    throw new Error('Maintenance journal lacks verified plan/backup evidence')
  return storageGeneration.parse({
    generationId: journal.generationId, manifestSha256: journal.manifestSha256, schemaVersion: journal.schemaVersion,
  })
}

/** The only runtime release point. Missing and malformed journals fail closed. */
export async function readCompleteGeneration(path: string): Promise<StorageGeneration> {
  const journal = await readMaintenanceJournal(path)
  if (journal.phase !== 'COMPLETE') throw new Error('Studio is in maintenance; storage generation is not COMPLETE')
  const generation = verifiedFields(journal)
  if (!journal.steps.SQL_ACTIVE || !journal.steps.CHECKPOINT_ACTIVE || !journal.steps.STORAGE_ACTIVE || !journal.steps.VERIFIED)
    throw new Error('Maintenance journal is COMPLETE without all activation evidence')
  return generation
}
export async function readPreparedCutoverManifest(manifestPath: string, journalPath: string) {
  const journal = await readMaintenanceJournal(journalPath)
  if (!['QUIESCING', 'BACKED_UP', 'STAGED', 'ACTIVATING'].includes(journal.phase))
    throw new Error('SQL cutover requires a maintenance-stage journal')
  const generation = storageGeneration.parse({
    generationId: journal.generationId, manifestSha256: journal.manifestSha256, schemaVersion: journal.schemaVersion,
  })
  if (!journal.planRef || !journal.planSha256 || !journal.sourceSchemaSha256)
    throw new Error('Maintenance journal lacks plan evidence')
  const bytes = await readProtectedFile(manifestPath, false)
  if (createHash('sha256').update(bytes).digest('hex') !== journal.planSha256)
    throw new Error('Cutover manifest file does not match the journal plan hash')
  const manifest = JSON.parse(bytes.toString('utf8')) as CutoverManifest
  verifyManifestDigest(manifest, generation.manifestSha256)
  if (manifest.catalog.generationId !== generation.generationId)
    throw new Error('Cutover manifest generation does not match the journal')
  if (manifest.catalog.sourceSchemaSha256 !== journal.sourceSchemaSha256 ||
    JSON.stringify(manifest.catalog.sourceSchemaHistory) !== JSON.stringify(journal.sourceSchemaHistory))
    throw new Error('Cutover manifest source migration history does not match the journal')
  return { manifest, generation, journal }
}
export async function readApprovedCutoverManifest(manifestPath: string, journalPath: string) {
  const prepared = await readPreparedCutoverManifest(manifestPath, journalPath)
  if (prepared.journal.phase === 'QUIESCING') throw new Error('SQL cutover requires a verified maintenance-stage journal')
  verifiedFields(prepared.journal)
  return prepared
}
export function assertMatchingGeneration(actual: StorageGeneration, expected: StorageGeneration) {
  const value = storageGeneration.parse(actual)
  if (value.generationId !== expected.generationId || value.manifestSha256 !== expected.manifestSha256 ||
    value.schemaVersion !== expected.schemaVersion)
    throw new Error('Storage generation mismatch')
}
export async function readGitGeneration(workspace: string): Promise<StorageGeneration> {
  try {
    const value = z.strictObject({ version: z.literal(1), ...storageGeneration.shape }).parse(
      JSON.parse((await readProtectedFile(join(workspace, 'storage-generation.json'), true)).toString('utf8')))
    return { generationId: value.generationId, manifestSha256: value.manifestSha256, schemaVersion: value.schemaVersion }
  } catch { throw new Error('Missing, unreadable or invalid Git storage generation receipt') }
}

/** Use for Web/Worker/Init; the Controller uses only granted app columns.
 * Roles compare their actual available receipts; no duplicate attestations. */
export async function assertAppStorageReady(db: Kysely<any>, journalPath: string, controller = false) {
  const generation = await readCompleteGeneration(journalPath)
  await assertAppGeneration(db, generation, controller)
  return generation
}
