import { test } from 'node:test'
import { certifyExistingMigrations } from './migration-certification/existing-migrations'

test('SQLite certifies historical upgrades and coordinated recovery', () =>
  certifyExistingMigrations('sqlite'))

const url = process.env.NT_CERT_PG_URL
test('PostgreSQL certifies historical upgrades and coordinated recovery', { skip: !url }, () =>
  certifyExistingMigrations('postgres', url))
