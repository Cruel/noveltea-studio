import { createPiRuntimeProvider } from '@noveltea/engine'
import { join } from 'node:path'
import { KyselySteeringStore } from '../db/steering-store'
import { EmbeddedTurnService } from './embedded-turn-service.server'
import { openCheckpointer } from './checkpointer.server'
import { openMigratedDatabase } from '../db/migrations'
import { databaseOptions, studioDataDir } from '../db/options'
import { StudioStore } from '../db/studio-store'
import { getRequest } from '@tanstack/react-start/server'
import { readAuthConfig } from './auth-config'
import { createStudioAuth } from './auth.server'
import { requireUser } from './session.server'
import { SettingsService } from './settings.server'
import { StoryRepoManager } from './story-repo.server'

async function initializeStudio() {
  const options = databaseOptions()
  const config = readAuthConfig()
  const connection = await openMigratedDatabase(options)
  try {
    const store = new StudioStore(connection.shared)
    const auth = config.mode === 'oauth' ? createStudioAuth(connection.db, config) : undefined
    const settings = new SettingsService(store, config.mode === 'oauth'
      ? async () => ({ models: [], message: 'Configure your Pi credentials before starting a Turn.' }) : undefined)
    if (config.mode === 'local') {
      const user = await requireUser(store)
      await settings.get(user.id)
    }
    const repos = new StoryRepoManager(store, studioDataDir(), config.mode)
    const turns = new EmbeddedTurnService(store, repos, settings, {
      runtime: config.mode === 'local'
        ? createPiRuntimeProvider({ sessionsDir: join(studioDataDir(), 'pi-sessions') })
        : { async run() { throw new Error('Per-user Pi credentials are not configured') } },
      checkpointer: await openCheckpointer(options, studioDataDir()),
      steeringStore: new KyselySteeringStore(connection.shared),
    })
    const inspector = turns.inspector
    return { store, repos, turns, settings, inspector, config, auth }
  } catch (error) {
    await connection.shared.close()
    throw error
  }
}

let studio: ReturnType<typeof initializeStudio> | undefined
export async function studioServices() {
  studio ??= initializeStudio().catch(error => {
    studio = undefined
    throw error
  })
  return studio
}

export async function studioContext(request?: Request) {
  const services = await studioServices()
  const { store, config, auth } = services
  const user = await requireUser(store, config, auth, request ?? (config.mode === 'oauth' ? getRequest() : undefined))
  return { ...services, user }
}
