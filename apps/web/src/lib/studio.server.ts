import { openMigratedDatabase } from '../db/migrations'
import { databaseOptions, studioDataDir } from '../db/options'
import { StudioStore } from '../db/studio-store'
import { requireUser } from './session.server'
import { SettingsService } from './settings.server'
import { StoryRepoManager } from './story-repo.server'

async function initializeStudio() {
  const connection = await openMigratedDatabase(databaseOptions())
  try {
    const store = new StudioStore(connection.shared)
    const user = await requireUser(store)
    const settings = new SettingsService(store)
    await settings.get(user.id)
    return { store, settings, repos: new StoryRepoManager(store, studioDataDir()) }
  } catch (error) {
    await connection.shared.close()
    throw error
  }
}

let studio: ReturnType<typeof initializeStudio> | undefined
export async function studioContext() {
  studio ??= initializeStudio().catch(error => {
    studio = undefined
    throw error
  })
  const { store, repos, settings } = await studio
  const user = await requireUser(store)
  return { store, repos, user, settings }
}
