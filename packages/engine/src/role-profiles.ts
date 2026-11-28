import { isLunaModelId, resolveRoleThinkingLevel } from "./pi-provider.js";
import type { PiRole, PiRoleConfig, PiRoleConfigs, RoleProfiles, RoleScope } from "./pi-runtime.js";

export function resolveRoleProfile(scope: RoleScope, profiles?: RoleProfiles, roles?: PiRoleConfigs): PiRoleConfig {
  const base = scope.split(":")[0] as PiRole;
  const config = profiles?.[scope] ?? profiles?.[base] ?? roles?.[base] ?? profiles?.default ?? {};
  return profiles && config.model && isLunaModelId(config.model)
    ? { ...config, thinking: resolveRoleThinkingLevel(config.model, config.thinking) }
    : config;
}

export function authorRoleScope(skills: readonly string[], profiles?: RoleProfiles): RoleScope {
  return skills.map((skill): RoleScope => `author:${skill}`).find((scope) => profiles?.[scope]) ?? "author";
}

export function needsBoundedPlanner(profiles: RoleProfiles, roles?: PiRoleConfigs): boolean {
  const scopes: RoleScope[] = ["planner", "author",
    ...Object.keys(profiles).filter((scope): scope is RoleScope => scope.startsWith("author:"))];
  return scopes.some((scope) => isLunaModelId(resolveRoleProfile(scope, profiles, roles).model ?? ""));
}
