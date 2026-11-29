import { createPiRuntimeProvider } from '@noveltea/engine'
import { join, sep } from 'node:path'
import { mkdir, realpath } from 'node:fs/promises'
import { KyselySteeringStore } from '../db/steering-store'
import { EmbeddedTurnService } from './embedded-turn-service.server'
import { openCheckpointer } from './checkpointer.server'
import { openMigratedDatabase } from '../db/migrations'
import { databaseOptions, studioDataDir, studioWorkspaceDir } from '../db/options'
import { StudioStore } from '../db/studio-store'
import { getRequest } from '@tanstack/react-start/server'
import { readAuthConfig } from './auth-config'
import { createStudioAuth } from './auth.server'
import { requireUser } from './session.server'
import { SettingsService } from './settings.server'
import { createGitHosting } from './git-hosting.server'
import { PiVault } from './pi-credentials.server'
import { PublicationService } from './publication.server'
import { StoryRepoManager } from './story-repo.server'

async function initializeStudio() {
  const options = databaseOptions()
  const config = readAuthConfig()
  const connection = await openMigratedDatabase(options)
  try {
    const store = new StudioStore(connection.shared)
    const auth = config.mode === 'oauth' ? createStudioAuth(connection.db, config) : undefined
    const vault = config.mode === 'oauth' ? new PiVault(connection.shared) : undefined
    const settings = new SettingsService(store, vault ? owner => vault.catalog(owner) : undefined)
    if (config.mode === 'local') {
      const user = await requireUser(store)
      await settings.get(user.id)
    }
    const hosting = createGitHosting(config, store, auth)
    const workspaceDir = studioWorkspaceDir()
    await mkdir(workspaceDir, { recursive: true, mode: 0o700 })
    await mkdir(studioDataDir(), { recursive: true, mode: 0o700 })
    const dataRoot = await realpath(studioDataDir())
    const workspaceRoot = await realpath(workspaceDir)
    if (workspaceRoot !== workspaceDir || workspaceRoot === dataRoot || workspaceRoot.startsWith(dataRoot + sep) || dataRoot.startsWith(workspaceRoot + sep))
      throw new Error('STUDIO_GIT_CACHE_DIR must be a separate non-symlink workspace root')
    const repos = new StoryRepoManager(store, studioDataDir(), config.mode, hosting, { workspaceDir })
    const turns = new EmbeddedTurnService(store, repos, settings, {
      runtime: config.mode === 'local'
        ? createPiRuntimeProvider({ sessionsDir: join(studioDataDir(), 'pi-sessions') })
        : createPiRuntimeProvider({ sessionsDir: join(studioDataDir(), 'pi-sessions'),
          suppressAmbientHostCredentials: true, modelRuntime: owner => vault!.runtime(owner) }),
      ...(vault ? { tracing: { enabled: false } } : {}),
      checkpointer: await openCheckpointer(options, studioDataDir()),
      steeringStore: new KyselySteeringStore(connection.shared),
    })
    const inspector = turns.inspector
    const publication = new PublicationService(store, repos, turns, hosting)
    return { store, repos, turns, settings, inspector, config, auth, hosting, vault, publication }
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
