import { join } from 'node:path'
import Database from 'better-sqlite3'
import { Pool } from 'pg'
import type { Kysely } from 'kysely'
import type { DatabaseOptions } from './kysely-connection'
import type { StorageGeneration } from './migrations/cutover'
import { assertAppStorageReady, assertMatchingGeneration, readGitGeneration } from './storage-generation'
import { assertCheckpointerReady } from '../lib/checkpointer.server'

type Receipt = StorageGeneration & { singleton: number }
type Downstream = () => Promise<StorageGeneration>
export async function assertCheckpointGeneration(options: DatabaseOptions, data: string, expected: StorageGeneration) {
  await assertCheckpointerReady(options, data)
  const query = 'select singleton, generation_id as "generationId", manifest_sha256 as "manifestSha256", schema_version as "schemaVersion" from '
  let rows: Receipt[]
  if (options.backend === 'sqlite') {
    const db = new Database(join(data, 'checkpoints.sqlite'), { readonly: true, fileMustExist: true })
    try { rows = db.prepare(query + 'studio_storage_generation').all() as Receipt[] }
    finally { db.close() }
  } else {
    const pool = new Pool(options.connection)
    try { rows = (await pool.query<Receipt>(query + 'studio_checkpoints.studio_storage_generation')).rows }
    finally { await pool.end() }
  }
  if (rows.length !== 1 || rows[0]?.singleton !== 1) throw new Error('Invalid checkpoint storage generation receipt')
  const { singleton: _singleton, ...generation } = rows[0]
  assertMatchingGeneration(generation, expected)
}

/** The role-specific readiness seams. #52 supplies the actual Git/checkpoint
 * receipts, and #54 connects these checks to runtime health and RPC/mount
 * admission. Never mount stores solely to duplicate a downstream check. */
export async function assertControllerStorageReady(db: Kysely<any>, journal: string, workspace: string) {
  const generation = await assertAppStorageReady(db, journal, true)
  assertMatchingGeneration(await readGitGeneration(workspace), generation)
  return generation
}
export async function assertLocalStorageReady(db: Kysely<any>, journal: string, workspace: string, options: DatabaseOptions, data: string) {
  const generation = await assertAppStorageReady(db, journal)
  assertMatchingGeneration(await readGitGeneration(workspace), generation)
  await assertCheckpointGeneration(options, data, generation)
  return generation
}
export async function assertWorkerStorageReady(db: Kysely<any>, journal: string, workspace: string, options: DatabaseOptions, data: string, controller: Downstream) {
  const generation = await assertLocalStorageReady(db, journal, workspace, options, data)
  assertMatchingGeneration(await controller(), generation)
  return generation
}
export async function assertWebStorageReady(db: Kysely<any>, journal: string, worker: Downstream) {
  const generation = await assertAppStorageReady(db, journal)
  assertMatchingGeneration(await worker(), generation)
  return generation
}
