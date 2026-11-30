import { randomUUID } from 'node:crypto'
import type { Steering, SteeringInput, SteeringStore, ThreadKey } from '@noveltea/engine'
import type { SharedDatabase, WriteGuard } from './kysely-connection'
import type { StudioDb, ThreadSteering } from './migrations/legacy-studio-db'
import { studioTimestamp } from './kysely-values'

const guard = (key: ThreadKey): WriteGuard => ({ ownerId: key.ownerId, kind: 'thread', id: key.threadId })
const steering = (row: ThreadSteering): Steering => ({
  id: row.id, message: row.message, status: row.status === 'delivered' ? 'delivered' : 'pending',
})

export class KyselySteeringStore implements SteeringStore {
  private onChanged?: (key: ThreadKey) => void

  constructor(private readonly db: SharedDatabase<StudioDb>) {}

  observeChanges(listener: (key: ThreadKey) => void) { this.onChanged = listener }

  private changed(key: ThreadKey) {
    try { this.onChanged?.({ ownerId: key.ownerId, threadId: key.threadId }) }
    catch { /* Transient observers must not invalidate committed writes. */ }
  }

  enqueue(key: SteeringInput): Promise<Steering> {
    const id = randomUUID()
    return this.db.withWriteTransaction([guard(key)], async tx => {
      // Keep FIFO ordering even when several requests arrive in the same millisecond.
      const last = await tx.selectFrom('threadSteering').select('createdAt')
        .where('ownerId', '=', key.ownerId).where('threadId', '=', key.threadId)
        .orderBy('createdAt', 'desc').executeTakeFirst()
      const createdAt = studioTimestamp(new Date(Math.max(Date.now(), last ? Date.parse(last.createdAt) + 1 : 0)))
      return steering(await tx.insertInto('threadSteering').values({
        id, ownerId: key.ownerId, threadId: key.threadId, message: key.message,
        status: 'pending', createdAt, deliveryId: null, deliveredAt: null,
      }).returningAll().executeTakeFirstOrThrow())
    }).then(entry => { this.changed(key); return entry })
  }

  async listPending(key: ThreadKey): Promise<readonly Steering[]> {
    return (await this.db.read.selectFrom('threadSteering').selectAll()
      .where('ownerId', '=', key.ownerId).where('threadId', '=', key.threadId)
      .where('status', '=', 'pending').orderBy('createdAt').orderBy('id').execute()).map(steering)
  }

  drainPending(key: ThreadKey, deliveryId: string): Promise<readonly Steering[]> {
    if (!deliveryId) throw new Error('A Steering delivery ID is required')
    return this.db.withWriteTransaction([guard(key)], async tx => {
      const rows = await tx.selectFrom('threadSteering').selectAll()
        .where('ownerId', '=', key.ownerId).where('threadId', '=', key.threadId)
        .orderBy('createdAt').orderBy('id').execute()
      if (rows.some(row => row.deliveryId !== null)) throw new Error('Settle the previous Steering delivery before draining.')
      const pending = rows.filter(row => row.status === 'pending')
      if (!pending.length) return []
      await tx.updateTable('threadSteering').set({ status: 'delivered', deliveryId, deliveredAt: studioTimestamp(new Date()) })
        .where('ownerId', '=', key.ownerId).where('threadId', '=', key.threadId).where('status', '=', 'pending').execute()
      return pending.map(row => ({ ...steering(row), status: 'delivered' as const }))
    }).then(items => { if (items.length) this.changed(key); return items })
  }

  settleDelivery(key: ThreadKey, checkpointedDeliveryId: string | null): Promise<void> {
    return this.db.withWriteTransaction([guard(key)], async tx => {
      let acknowledged = 0n
      if (checkpointedDeliveryId !== null) {
        const result = await tx.updateTable('threadSteering').set({ deliveryId: null })
          .where('ownerId', '=', key.ownerId).where('threadId', '=', key.threadId)
          .where('deliveryId', '=', checkpointedDeliveryId).executeTakeFirst()
        acknowledged = result.numUpdatedRows
      }
      const restored = await tx.updateTable('threadSteering').set({ status: 'pending', deliveredAt: null, deliveryId: null })
        .where('ownerId', '=', key.ownerId).where('threadId', '=', key.threadId)
        .where('deliveryId', 'is not', null).executeTakeFirst()
      return acknowledged + restored.numUpdatedRows
    }).then(count => { if (count > 0n) this.changed(key) })
  }

  requeue(key: ThreadKey, items: readonly Steering[]): Promise<void> {
    if (!items.length) return Promise.resolve()
    return this.db.withWriteTransaction([guard(key)], async tx => {
      return tx.updateTable('threadSteering').set({ status: 'pending', deliveredAt: null, deliveryId: null })
        .where('ownerId', '=', key.ownerId).where('threadId', '=', key.threadId)
        .where('deliveryId', 'is not', null).where('id', 'in', items.map(s => s.id)).executeTakeFirst()
    }).then(result => { if (result.numUpdatedRows > 0n) this.changed(key) })
  }
}
