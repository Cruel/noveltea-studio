import { createPiRuntimeProvider } from '@noveltea/engine'
import { join } from 'node:path'
import { KyselySteeringStore } from '../db/steering-store'
import { EmbeddedTurnService } from './embedded-turn-service.server'
import { openCheckpointer } from './checkpointer.server'
import { openMigratedDatabase } from '../db/migrations'
import { databaseOptions, studioDataDir } from '../db/options'
import { StudioStore } from '../db/studio-store'
import { requireUser } from './session.server'
import { SettingsService } from './settings.server'
import { StoryInspectorService } from './story-inspector.server'
import { StoryRepoManager } from './story-repo.server'

async function initializeStudio() {
  const options = databaseOptions()
  const connection = await openMigratedDatabase(options)
  try {
    const store = new StudioStore(connection.shared)
    const user = await requireUser(store)
    const settings = new SettingsService(store)
    await settings.get(user.id)
    const repos = new StoryRepoManager(store, studioDataDir())
    const turns = new EmbeddedTurnService(store, repos, settings, {
      runtime: createPiRuntimeProvider({ sessionsDir: join(studioDataDir(), 'pi-sessions') }),
      checkpointer: await openCheckpointer(options, studioDataDir()),
      steeringStore: new KyselySteeringStore(connection.shared),
    })
    const inspector = new StoryInspectorService(repos, (key, includeHistory) => turns.inspectStoryRevision(key, includeHistory))
    return { store, repos, turns, settings, inspector }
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
  const { store, repos, turns, settings, inspector } = await studio
  const user = await requireUser(store)
  return { store, repos, turns, user, settings, inspector }
}
