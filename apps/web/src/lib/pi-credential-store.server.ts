import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import type { Credential, CredentialStore } from '@earendil-works/pi-ai'
import type { SharedDatabase } from '../db/kysely-connection'
import type { StudioDb } from '../db/migrations/legacy-studio-db'

const providerId = /^[a-z][a-z0-9-]{0,63}$/
export function encryptionKey(env: NodeJS.ProcessEnv = process.env) {
  const value = env.NT_PI_CREDENTIAL_KEY ?? ''
  const key = Buffer.from(value, 'base64')
  if (key.length !== 32 || key.toString('base64') !== value)
    throw new Error('NT_PI_CREDENTIAL_KEY must be a base64-encoded 32-byte key')
  return key
}

export function seal(owner: string, provider: string, value: Credential, key: Buffer) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(owner + '\0' + provider))
  const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()])
  return [iv, cipher.getAuthTag(), body].map(part => part.toString('base64')).join('.')
}

export function unseal(owner: string, provider: string, value: string, key: Buffer): Credential {
  try {
    const parts = value.split('.')
    if (parts.length !== 3) throw new Error()
    const [iv, tag, body] = parts.map(part => {
      const bytes = Buffer.from(part, 'base64')
      if (bytes.toString('base64') !== part) throw new Error()
      return bytes
    })
    if (!iv || !tag || !body || iv.length !== 12 || tag.length !== 16) throw new Error()
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAAD(Buffer.from(owner + '\0' + provider))
    decipher.setAuthTag(tag)
    const result = JSON.parse(Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8')) as Credential
    if (result.type === 'api_key' && typeof result.key === 'string' && result.key.length) return result
    if (result.type === 'oauth' && typeof result.access === 'string' && typeof result.refresh === 'string' &&
      Number.isFinite(result.expires)) return result
    throw new Error()
  } catch { throw new Error('Invalid encrypted Pi credential') }
}

/** One trusted process owns the vault. CAS protects against stale writes even across
 * processes; ciphertext comparison also prevents delete/reinsert revision ABA. */
export class PiCredentialStore {
  private readonly mutations = new Map<string, Promise<void>>()
  constructor(private readonly db: SharedDatabase<StudioDb>, private readonly key: Buffer, private readonly onMutation: (owner: string) => void) {
    if (key.length !== 32) throw new Error('Invalid Pi credential encryption key')
  }

  credentials(ownerId: string): CredentialStore {
    const readRow = (provider: string) => this.db.read.selectFrom('piCredentials').selectAll()
      .where('ownerId', '=', ownerId).where('provider', '=', provider).executeTakeFirst()
    const guard = [{ kind: 'owner' as const, ownerId, id: ownerId }]
    const validate = (provider: string) => { if (!providerId.test(provider)) throw new Error('Invalid Pi provider') }
    const serialize = async <T>(provider: string, work: () => Promise<T>): Promise<T> => {
      const id = JSON.stringify([ownerId, provider])
      const previous = this.mutations.get(id)
      let release!: () => void
      const pending = new Promise<void>(resolve => { release = resolve })
      this.mutations.set(id, pending)
      if (previous) await previous
      try { return await work() }
      finally { release(); if (this.mutations.get(id) === pending) this.mutations.delete(id) }
    }
    return {
      read: async (provider, options) => {
        options?.signal?.throwIfAborted()
        validate(provider)
        const row = await readRow(provider)
        return row ? unseal(ownerId, provider, row.ciphertext, this.key) : undefined
      },
      list: async options => {
        options?.signal?.throwIfAborted()
        const rows = await this.db.read.selectFrom('piCredentials').selectAll().where('ownerId', '=', ownerId).execute()
        return rows.map(row => ({ providerId: row.provider, type: unseal(ownerId, row.provider, row.ciphertext, this.key).type }))
      },
      modify: async (provider, fn, options) => serialize(provider, async () => {
        validate(provider)
        options?.signal?.throwIfAborted()
        const row = await readRow(provider)
        const current = row ? unseal(ownerId, provider, row.ciphertext, this.key) : undefined
        const next = await fn(current)
        options?.signal?.throwIfAborted()
        if (!next) return current
        if (JSON.stringify(next).length > 16384) throw new Error('Pi credential exceeds size limit')
        const ciphertext = seal(ownerId, provider, next, this.key)
        await this.db.withWriteTransaction(guard, async tx => {
          options?.signal?.throwIfAborted()
          const updatedAt = new Date().toISOString()
          const changed = row
            ? (await tx.updateTable('piCredentials').set({ ciphertext, revision: row.revision + 1, updatedAt })
              .where('ownerId', '=', ownerId).where('provider', '=', provider)
              .where('revision', '=', row.revision).where('ciphertext', '=', row.ciphertext).executeTakeFirst()).numUpdatedRows
            : (await tx.insertInto('piCredentials').values({ ownerId, provider, ciphertext, updatedAt })
              .onConflict(c => c.columns(['ownerId', 'provider']).doNothing()).executeTakeFirst()).numInsertedOrUpdatedRows
          if (changed !== 1n) throw new Error('Pi credential changed concurrently; reconnect before retrying')
        })
        this.onMutation(ownerId)
        return next
      }),
      delete: async (provider, options) => serialize(provider, async () => {
        validate(provider)
        await this.db.withWriteTransaction(guard, async tx => {
          options?.signal?.throwIfAborted()
          await tx.deleteFrom('piCredentials').where('ownerId', '=', ownerId).where('provider', '=', provider).execute()
        })
        this.onMutation(ownerId)
      }),
    }
  }
}
