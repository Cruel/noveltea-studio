import type { StudioStore } from '../db/studio-store'

export async function requireUser(store: StudioStore) {
  const user = await store.ensureUser({
    id: 'local-admin', email: 'admin@local.invalid', name: 'Local admin', role: 'admin',
  })
  return { id: user.id, name: user.name, email: user.email }
}
