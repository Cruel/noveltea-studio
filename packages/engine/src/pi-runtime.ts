import type { ThinkingLevel } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { InstalledSkill } from "./skills.js";

export type PiRole = "planner" | "author" | "reviewer";

export interface PiRoleConfig {
  readonly model?: string;
  readonly thinking?: ThinkingLevel | "off";
}

export type PiRoleConfigs = Readonly<Partial<Record<PiRole, PiRoleConfig>>>;

export interface PiRunRequest {
  readonly ownerId: string;
  readonly threadId: string;
  readonly role: PiRole;
  readonly roleConfig: PiRoleConfig;
  readonly sessionId: string;
  readonly prompt: string;
  readonly skills: readonly InstalledSkill[];
  readonly tools: readonly ToolDefinition[];
}

/** The host owns Pi session storage and credentials. Only expose the supplied tools. */
export interface PiRuntimeProvider {
  run(request: PiRunRequest): Promise<{ readonly tokens: number }>;
}
