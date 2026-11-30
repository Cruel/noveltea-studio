import { discoverLocalPiModels } from '@noveltea/engine/local-model-catalog'
import type { StudioStore } from '../db/studio-store'
import type { OwnerSettings as OwnerRow, Threads } from '../db/migrations/legacy-studio-db'
import { ownerSettingsSchema, threadSettingsSchema, validateProfiles, starterProfiles, resolveTurnSettings, type ModelCatalog, type OwnerSettings, type ThreadSettings } from './settings'

export async function localModelCatalog(): Promise<ModelCatalog> {
  try {
    const models = await discoverLocalPiModels()
    return { models, message: models.length ? null : 'No available Pi models. Run pi /login or configure a supported API key, then refresh.' }
  } catch {
    return { models: [], message: 'Unable to load local Pi models. Check Pi configuration and credentials, then refresh.' }
  }
}

function decodeProfiles(json: string) {
  const value: unknown = JSON.parse(json)
  return json === '{}' ? null : value
}
function ownerSettings(row: OwnerRow): OwnerSettings {
  return ownerSettingsSchema.parse({ profiles: decodeProfiles(row.roleProfilesJson) ?? [], budget: JSON.parse(row.defaultBudgetJson) })
}
function threadSettings(row: Threads): ThreadSettings {
  return threadSettingsSchema.parse({ profiles: decodeProfiles(row.roleOverridesJson), budget: JSON.parse(row.budgetOverridesJson), mode: row.defaultMode })
}

/** Local catalog is injected for deterministic tests; no credential payload crosses this boundary. */
export class SettingsService {
  constructor(private readonly store: StudioStore, private readonly discover: (ownerId: string) => Promise<ModelCatalog> = localModelCatalog) {}

  async get(ownerId: string) {
    const catalog = await this.discover(ownerId)
    let row = await this.store.getSettings(ownerId)
    if (row.roleProfilesJson === '{}' && catalog.models.length) {
      await this.store.seedProfiles(ownerId, starterProfiles(catalog.models))
      row = await this.store.getSettings(ownerId)
    }
    return { settings: ownerSettings(row), catalog }
  }

  async save(ownerId: string, input: OwnerSettings) {
    const settings = ownerSettingsSchema.parse(input)
    const current = ownerSettings(await this.store.getSettings(ownerId))
    // Budget edits do not require usable credentials or replace the current profile set.
    if (JSON.stringify(settings.profiles) === JSON.stringify(current.profiles)) {
      return ownerSettings(await this.store.setDefaultBudget(ownerId, settings.budget))
    }
    validateProfiles(settings.profiles, (await this.discover(ownerId)).models, current.profiles)
    await this.store.setSettings(ownerId, settings.profiles, settings.budget)
    return settings
  }

  async getThread(ownerId: string, threadId: string) {
    return threadSettings(await this.store.getThread(ownerId, threadId))
  }

  async saveThread(ownerId: string, threadId: string, input: ThreadSettings) {
    const settings = threadSettingsSchema.parse(input)
    const current = await this.getThread(ownerId, threadId)
    if (settings.profiles) validateProfiles(settings.profiles, (await this.discover(ownerId)).models, current.profiles ?? [])
    await this.store.setThreadSettings(ownerId, threadId, settings)
    return settings
  }

  async resolve(ownerId: string, threadId: string) {
    const { settings, catalog } = await this.get(ownerId)
    const thread = await this.getThread(ownerId, threadId)
    validateProfiles(thread.profiles ?? settings.profiles, catalog.models)
    return resolveTurnSettings(settings, thread)
  }
}
