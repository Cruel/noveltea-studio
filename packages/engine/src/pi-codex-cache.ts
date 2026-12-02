import { createHash } from "node:crypto";
import {
  clampThinkingLevel,
  type Api,
  type Context,
  type Model,
  type ModelsSimpleStreamOptions,
  type ThinkingLevel,
  type Tool,
} from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`).join(",")}}`;
}

export function leadingDeclaredTools(context: Context, fallbackTools: readonly ToolDefinition[]): readonly Tool[] {
  for (const message of context.messages) {
    if ((message as { role?: string }).role !== "system") continue;
    const toolsAdded = (message as { toolsAdded?: readonly Tool[] }).toolsAdded;
    if (toolsAdded && toolsAdded.length > 0) return toolsAdded;
    break;
  }
  if (context.tools && context.tools.length > 0) return context.tools;
  return fallbackTools;
}

export function fingerprintToolDefinitions(tools: readonly Tool[]): string {
  const canonical = tools.map((tool) => {
    const constrainedSampling = (tool as { constrainedSampling?: unknown }).constrainedSampling;
    return {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      ...(constrainedSampling !== undefined ? { constrainedSampling } : {}),
    };
  });
  return createHash("sha256").update(canonicalJson(canonical)).digest("hex");
}

export function normalizeEndpointScope(baseUrl: string | undefined): string {
  if (!baseUrl?.trim()) return "";
  try {
    const url = new URL(baseUrl.trim());
    // Strip userinfo, query parameters, and fragments so secrets can never enter cache key material.
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return baseUrl.trim().split(/[?#]/, 1)[0]!.replace(/\/+$/, "");
  }
}

export function resolveEffectiveReasoningEffort(
  model: Model<Api>,
  context: Context,
  reasoning: ThinkingLevel | undefined,
): string {
  // Pi 1.7.0 `openai-codex-responses` uses `effortBaseline: "initial"`: once a session has an
  // assistant message with `providerThinkingLevel`, later thinking changes go in
  // `configuration_update` items while top-level `body.reasoning.effort` stays pinned to initial.
  const compat = model.compat as { readonly supportsMidConvoEffort?: boolean } | undefined;
  if (compat?.supportsMidConvoEffort) {
    for (const message of context.messages) {
      if (message.role !== "assistant") continue;
      const recorded = (message as { providerThinkingLevel?: string }).providerThinkingLevel;
      if (typeof recorded === "string" && recorded.length > 0) {
        return recorded;
      }
      break;
    }
  }
  const clamped = reasoning ? clampThinkingLevel(model, reasoning) : "off";
  if (clamped === "off") {
    if (!model.reasoning) return "none";
    const mapped = model.thinkingLevelMap?.off;
    return mapped === undefined ? "none" : String(mapped);
  }
  return String(model.thinkingLevelMap?.[clamped] ?? clamped);
}

export interface CodexCacheIdentityContext {
  readonly enabled: boolean;
  readonly retryEnabled: boolean;
  readonly ownerId: string;
  readonly credentialScopeTag: string;
  readonly localSessionId: string;
  readonly primedMethodologyFingerprint: string;
  readonly fallbackTools: readonly ToolDefinition[];
}

export function deriveCodexPromptCacheKey(params: {
  readonly ownerId: string;
  readonly isolation: "isolated" | "ambient";
  readonly credentialScopeTag: string;
  readonly authSource: string;
  readonly endpointUrl: string | undefined;
  readonly model: Model<Api>;
  readonly context: Context;
  readonly fallbackTools: readonly ToolDefinition[];
  readonly primedMethodologyFingerprint: string;
  readonly streamOptions?: ModelsSimpleStreamOptions;
}): string {
  const toolSchemaFingerprint = fingerprintToolDefinitions(leadingDeclaredTools(params.context, params.fallbackTools));
  const payload = {
    v: "nt-codex-cache-v1",
    ownerId: params.ownerId,
    isolation: params.isolation,
    credentialScope: params.credentialScopeTag,
    authSource: params.authSource,
    endpoint: normalizeEndpointScope(params.endpointUrl),
    api: params.model.api,
    provider: params.model.provider,
    modelId: params.model.id,
    toolSchemaFingerprint,
    methodologyFingerprint: params.primedMethodologyFingerprint,
    reasoningEffort: resolveEffectiveReasoningEffort(params.model, params.context, params.streamOptions?.reasoning),
    serviceTier: (params.streamOptions as { readonly serviceTier?: string } | undefined)?.serviceTier ?? null,
  };
  // 54 chars total, strictly under OpenAI's 64-char prompt_cache_key limit.
  return `nt-p1-${createHash("sha256").update(canonicalJson(payload)).digest("hex").slice(0, 48)}`;
}

export function applyCodexSharedCachePolicy(
  cacheContext: CodexCacheIdentityContext,
  model: Model<Api>,
  context: Context,
  streamOptions: ModelsSimpleStreamOptions | undefined,
  isolation: "isolated" | "ambient",
  authSource: string,
  endpointUrl: string | undefined = model.baseUrl,
): ModelsSimpleStreamOptions | undefined {
  if (
    !cacheContext.enabled ||
    model.api !== "openai-codex-responses" ||
    streamOptions?.cacheRetention === "none" ||
    streamOptions?.sessionId !== cacheContext.localSessionId
  ) {
    return streamOptions;
  }
  const cacheKey = deriveCodexPromptCacheKey({
    ownerId: cacheContext.ownerId,
    isolation,
    credentialScopeTag: cacheContext.credentialScopeTag,
    authSource,
    endpointUrl,
    model,
    context,
    fallbackTools: cacheContext.fallbackTools,
    primedMethodologyFingerprint: cacheContext.primedMethodologyFingerprint,
    streamOptions,
  });
  // Explicit SSE avoids Pi's process-global WebSocket continuation cache (`websocketSessionCache`),
  // which keys connections and `previous_response_id` state by `options.sessionId`.
  // Scope transient HTTP SSE retries strictly to this Codex SSE seam rather than global Pi defaults.
  return {
    ...streamOptions,
    sessionId: cacheKey,
    transport: "sse",
    maxRetries: streamOptions?.maxRetries ?? (cacheContext.retryEnabled ? 2 : 0),
  };
}
