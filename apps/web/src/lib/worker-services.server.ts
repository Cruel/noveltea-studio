import { createPiRuntimeProvider } from '@noveltea/engine'
import { join, sep } from 'node:path'
import { mkdir, realpath } from 'node:fs/promises'
import { KyselySteeringStore } from '../db/steering-store'
import { EmbeddedTurnService } from './embedded-turn-service.server'
import { openCheckpointer } from './checkpointer.server'
import type { openRuntimeDatabase } from '../db/migrations'
import type { DatabaseOptions } from '../db/kysely-connection'
import { studioDataDir, studioWorkspaceDir } from '../db/options'
import { StudioStore } from '../db/studio-store'
import { SettingsService } from './settings.server'
import { GitHosting } from './git-hosting.server'
import { PiVault } from './pi-credentials.server'
import { PublicationService } from './publication.server'
import { StoryRepoManager } from './story-repo.server'
import { piCredentialsResponse } from './pi-credentials-http.server'
import { authError } from './session.server'

export async function createEmbeddedServices(connection: Awaited<ReturnType<typeof openRuntimeDatabase>>,
  options: DatabaseOptions, mode: 'local' | 'oauth', hosting = new GitHosting({}, async () => {
    throw authError(403, 'Remote access must be resolved by web.')
  })) {
  const store = new StudioStore(connection.shared)
  const vault = mode === 'oauth' ? new PiVault(connection.shared) : undefined
  const settings = new SettingsService(store, vault ? owner => vault.catalog(owner) : undefined)
  const workspaceDir = studioWorkspaceDir()
  await mkdir(workspaceDir, { recursive: true, mode: 0o700 })
  await mkdir(studioDataDir(), { recursive: true, mode: 0o700 })
  const dataRoot = await realpath(studioDataDir())
  const workspaceRoot = await realpath(workspaceDir)
  if (workspaceRoot !== workspaceDir || workspaceRoot === dataRoot || workspaceRoot.startsWith(dataRoot + sep) || dataRoot.startsWith(workspaceRoot + sep))
    throw new Error('STUDIO_GIT_CACHE_DIR must be a separate non-symlink workspace root')
  const repos = new StoryRepoManager(store, studioDataDir(), mode, hosting, { workspaceDir })
  const turns = new EmbeddedTurnService(store, repos, settings, {
    runtime: mode === 'local'
      ? createPiRuntimeProvider({ sessionsDir: join(studioDataDir(), 'pi-sessions') })
      : createPiRuntimeProvider({ sessionsDir: join(studioDataDir(), 'pi-sessions'),
        suppressAmbientHostCredentials: true, modelRuntime: owner => vault!.runtime(owner) }),
    ...(vault ? { tracing: { enabled: false } } : {}),
    checkpointer: await openCheckpointer(options, studioDataDir(), true),
    steeringStore: new KyselySteeringStore(connection.shared),
  })
  const inspector = turns.inspector
  const publication = new PublicationService(store, repos, turns, hosting)
  return { store, repos, turns, settings, inspector, publication, vault,
    piCredentials: vault ? (ownerId: string, request: Request) => piCredentialsResponse(vault, ownerId, request) : undefined }
}
