import type { PiRole, PiRoleConfig, PiRoleConfigs, RoleProfiles, RoleScope } from "./pi-runtime.js";

export function resolveRoleProfile(scope: RoleScope, profiles?: RoleProfiles, roles?: PiRoleConfigs): PiRoleConfig {
  const base = scope.split(":")[0] as PiRole;
  return profiles?.[scope] ?? profiles?.[base] ?? roles?.[base] ?? profiles?.default ?? {};
}

export function authorRoleScope(skills: readonly string[], profiles?: RoleProfiles): RoleScope {
  return skills.map((skill): RoleScope => `author:${skill}`).find((scope) => profiles?.[scope]) ?? "author";
}
