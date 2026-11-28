import { z } from 'zod'
import type { RoleProfiles, RoleScope, PiThinkingLevel, TurnBudget } from '@noveltea/engine'
import type { LocalPiModel } from '@noveltea/engine/local-model-catalog'

export type { LocalPiModel }
export const baseScopes = ['planner', 'author', 'reviewer'] as const
const scope = z.custom<RoleScope>(value => typeof value === 'string' && /^(planner|author|reviewer)(:[a-zA-Z0-9][a-zA-Z0-9_.-]*)?$/.test(value), 'Invalid execution scope')
const thinking = z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) satisfies z.ZodType<PiThinkingLevel>
export const profileSchema = z.strictObject({
  id: z.string().min(1).max(200),
  name: z.string().trim().min(1).max(200),
  provider: z.string().min(1).max(200).regex(/^[^/\s]+$/),
  modelId: z.string().trim().min(1).max(500),
  thinking,
  scopes: z.array(scope).min(1),
})
export const budgetSchema = z.strictObject({
  maxWallTimeMs: z.int().nonnegative().optional(),
  maxModelCalls: z.int().nonnegative().optional(),
  maxTokens: z.int().nonnegative().optional(),
  maxCostUsd: z.number().nonnegative().optional(),
}) satisfies z.ZodType<TurnBudget>
export const ownerSettingsSchema = z.strictObject({ profiles: z.array(profileSchema), budget: budgetSchema })
export const threadSettingsSchema = z.strictObject({
  profiles: z.array(profileSchema).nullable(), budget: budgetSchema,
  mode: z.enum(['collaborative', 'autonomous']),
})
export type RoleProfile = z.infer<typeof profileSchema>
export type OwnerSettings = z.infer<typeof ownerSettingsSchema>
export type ThreadSettings = z.infer<typeof threadSettingsSchema>
export type ModelCatalog = { models: LocalPiModel[]; message: string | null }

export function preferredThinking(model: LocalPiModel): PiThinkingLevel {
  return model.thinkingLevels.includes('medium') ? 'medium' : model.thinkingLevels.at(-1) ?? 'off'
}

export function starterProfiles(models: LocalPiModel[]): RoleProfile[] {
  const model = models.find(m => m.thinkingLevels.includes('medium')) ?? models[0]
  if (!model) return []
  const selection = { provider: model.provider, modelId: model.id, thinking: preferredThinking(model) }
  return [
    { id: 'plan-review', name: 'Plan & Review', scopes: ['planner', 'reviewer'], ...selection },
    { id: 'author', name: 'Author', scopes: ['author'], ...selection },
  ]
}

export function validateProfiles(input: RoleProfile[], models?: LocalPiModel[], existing: RoleProfile[] = []): RoleProfiles {
  const profiles = z.array(profileSchema).parse(input)
  const ids = new Set<string>()
  const names = new Set<string>()
  const mapping: Partial<Record<RoleScope, { model: string; thinking: PiThinkingLevel }>> = {}
  for (const profile of profiles) {
    if (ids.has(profile.id) || names.has(profile.name.toLowerCase())) throw new Error('Role profile IDs and names must be unique')
    ids.add(profile.id); names.add(profile.name.toLowerCase())
    if (models) {
      const model = models.find(m => m.provider === profile.provider && m.id === profile.modelId)
      // A stored model selection may temporarily disappear from Pi's catalog.
      // Permit metadata/scope edits, but require discovery for any new selection.
      const retained = existing.some(p => p.id === profile.id && p.provider === profile.provider &&
        p.modelId === profile.modelId && p.thinking === profile.thinking)
      if (!model && !retained) throw new Error('Model unavailable for ' + profile.name + '. Choose an available Pi model.')
      if (model && !model.thinkingLevels.includes(profile.thinking) && !retained) throw new Error('Unsupported thinking level for ' + profile.name)
    }
    for (const scope of profile.scopes) {
      if (mapping[scope]) throw new Error('Execution scope assigned more than once: ' + scope)
      mapping[scope] = { model: profile.provider + '/' + profile.modelId, thinking: profile.thinking }
    }
  }
  for (const scope of baseScopes) if (!mapping[scope]) throw new Error('Assign a Role profile to ' + scope)
  return mapping
}

/** Thread profiles, if supplied, replace the owner scope map; budget fields inherit independently. */
export function resolveTurnSettings(owner: OwnerSettings, thread: ThreadSettings): { roleProfiles: RoleProfiles; budget: TurnBudget; mode: ThreadSettings['mode'] } {
  return {
    roleProfiles: validateProfiles(thread.profiles ?? owner.profiles),
    budget: budgetSchema.parse({ ...budgetSchema.parse(owner.budget), ...budgetSchema.parse(thread.budget) }),
    mode: threadSettingsSchema.shape.mode.parse(thread.mode),
  }
}
