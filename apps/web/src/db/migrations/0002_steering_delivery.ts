import type { Migration } from 'kysely/migration'

export const steeringDelivery: Migration = {
  async up(db) {
    await db.schema.alterTable('threadSteering').addColumn('deliveryId', 'text').execute()
  },
  async down(db) {
    await db.schema.alterTable('threadSteering').dropColumn('deliveryId').execute()
  },
}
