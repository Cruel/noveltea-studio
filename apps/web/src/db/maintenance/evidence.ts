// Durable maintenance evidence is intentionally not runtime state.
import { createHash, randomUUID } from 'node:crypto'
import { constants, existsSync, lstatSync, realpathSync } from 'node:fs'
import { open, rename, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import Database from 'better-sqlite3'
import { canonicalManifestJson } from '../migrations/catalog-plan'

/** Atomic durable replacement; the caller holds the exclusive lifecycle lock. */
export async function writeMaintenanceEvidence(path: string, value: unknown, mode: 0o600 | 0o640, replace = false) {
  const parent = dirname(path)
  if (!isAbsolute(path) || realpathSync(parent) !== parent || !lstatSync(parent).isDirectory())
    throw new Error('Maintenance evidence directory must be canonical')
  if (existsSync(path) && (!replace || !lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()))
    throw new Error('Maintenance evidence destination already exists or is unsafe')
  const bytes = canonicalManifestJson(value)
  const temporary = join(parent, '.maintenance-' + randomUUID())
  try {
    const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode)
    try { await file.writeFile(bytes, 'utf8'); await file.sync() }
    finally { await file.close() }
    await rename(temporary, path)
    const directory = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY)
    try { await directory.sync() } finally { await directory.close() }
  } finally {
    await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
  return createHash('sha256').update(bytes).digest('hex')
}

/** Use SQLite's online backup API, never copy a standalone WAL database.
 * This function does not itself prove writer quiescence across stores. */
export async function backupSqliteFile(source: string, destination: string) {
  if (!isAbsolute(source) || realpathSync(source) !== source ||
    !isAbsolute(destination) || realpathSync(dirname(destination)) !== dirname(destination) || existsSync(destination))
    throw new Error('SQLite backup paths must be canonical and destination absent')
  // Reserve a protected destination before SQLite opens it.
  const reserved = await open(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  await reserved.close()
  const db = new Database(source, { readonly: true, fileMustExist: true })
  try { await db.backup(destination) } finally { db.close() }
  const copy = new Database(destination, { readonly: true, fileMustExist: true })
  try {
    const rows = copy.pragma('integrity_check') as { integrity_check: string }[]
    if (rows.length !== 1 || rows[0]?.integrity_check !== 'ok') throw new Error('SQLite backup integrity check failed')
  } finally { copy.close() }
  const digest = await hashMaintenanceFile(destination)
  const parent = await open(dirname(destination), constants.O_RDONLY | constants.O_DIRECTORY)
  try { await parent.sync() } finally { await parent.close() }
  return digest
}

export async function hashMaintenanceFile(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  const hash = createHash('sha256')
  try {
    await file.sync()
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk)
  } finally { await file.close() }
  return hash.digest('hex')
}
