import { certifyExistingMigrations } from './existing-migrations'

const url = process.env.NT_CERT_PG_URL
if (!url) throw new Error('NT_CERT_PG_URL must point to a disposable PostgreSQL server with CREATEDB permission.')
for (const backend of ['sqlite', 'postgres'] as const) {
  await certifyExistingMigrations(backend, url)
  console.log(backend + ': historical upgrade and coordinated recovery certified (12 fault boundaries).')
}
