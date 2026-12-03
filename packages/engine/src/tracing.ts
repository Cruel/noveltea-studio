import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { LangGraphRunnableConfig } from "@langchain/langgraph";
import langsmithExtension, { type LangSmithExtensionOptions } from "@langchain/langsmith-pi-extension";
import { Client, RunTree } from "langsmith";
import { getCurrentRunTree, traceable, withRunTree } from "langsmith/traceable";
import type { PiRole, PiRoleConfig } from "./pi-runtime.js";

export interface StoryEngineTracingOptions {
  readonly enabled?: boolean;
  readonly client?: Client;
  readonly projectName?: string;
  readonly apiKey?: string;
  readonly apiUrl?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export type CreatePiLangSmithExtensionOptions = Omit<StoryEngineTracingOptions, "enabled">;

export interface TracedTurnRequest {
  readonly ownerId: string;
  readonly threadId: string;
  readonly kind: "start" | "resume" | "cancel";
  readonly objective?: string;
  readonly mode?: string;
  readonly checkpointId?: string;
}

export interface TracedPiRunMeta {
  readonly ownerId: string;
  readonly threadId: string;
  readonly role: PiRole;
  readonly roleConfig: PiRoleConfig;
  readonly sessionId: string;
  readonly lens?: string;
  readonly commitSha: string;
  readonly draftSha: string | null;
  readonly skillNames: readonly string[];
  readonly promptLength: number;
}

const SENSITIVE_METADATA_KEY = /(?:api[-_]?key|token|secret|password|authorization|authentication|(?:^|[-_.])auth(?:$|[-_.]))/i;
const TRACING_ENV_VARS = [
  "LANGSMITH_TRACING",
  "LANGSMITH_TRACING_V2",
  "LANGCHAIN_TRACING_V2",
  "LANGCHAIN_TRACING",
] as const;

function tryGetCurrentRunTree(): RunTree | undefined {
  try {
    return getCurrentRunTree(true);
  } catch {
    return undefined;
  }
}

export function isTracingEnvEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return TRACING_ENV_VARS.some((key) => env[key] === "true");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sanitizeMetadataValue(value: unknown, seen: WeakSet<object>): unknown {
  if (Array.isArray(value)) {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    return value.map((item) => sanitizeMetadataValue(item, seen));
  }
  if (isPlainRecord(value)) {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    const clean: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      if (!SENSITIVE_METADATA_KEY.test(key)) {
        clean[key] = sanitizeMetadataValue(nested, seen);
      }
    }
    return clean;
  }
  return value;
}

function sanitizeMetadata(metadata?: Readonly<Record<string, unknown>>): Record<string, unknown> {
  if (!metadata) return {};
  return sanitizeMetadataValue(metadata, new WeakSet()) as Record<string, unknown>;
}

function buildTurnMetadata(
  base: Readonly<Record<string, unknown>>,
  identity: { ownerId: string; threadId: string },
  extra: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return {
    ...base,
    "noveltea.owner_id": identity.ownerId,
    "noveltea.thread_id": identity.threadId,
    ...extra,
  };
}

type ResolvedTracingContext =
  | { readonly enabled: false }
  | {
      readonly enabled: true;
      readonly client?: Client;
      readonly projectName: string;
      readonly apiKey?: string;
      readonly apiUrl?: string;
      readonly metadata: Record<string, unknown>;
    };

function resolveTracingContext(options?: StoryEngineTracingOptions): ResolvedTracingContext {
  if (options?.enabled === false) {
    return { enabled: false };
  }
  const ambient = tryGetCurrentRunTree();
  if (ambient?.tracingEnabled === false && options?.enabled !== true) {
    return { enabled: false };
  }
  const active = options?.enabled === true || ambient?.tracingEnabled === true || isTracingEnvEnabled();
  if (!active) {
    return { enabled: false };
  }
  const projectName = options?.projectName ?? ambient?.project_name ?? process.env.LANGSMITH_PROJECT ?? "noveltea-studio";
  const apiKey = options?.apiKey ?? process.env.LANGSMITH_API_KEY;
  const apiUrl = options?.apiUrl ?? process.env.LANGSMITH_ENDPOINT;
  let client = options?.client ?? ambient?.client;
  if (!client) {
    if (options?.enabled === true && !apiKey && !apiUrl) {
      throw new Error("LangSmith tracing is enabled, but no client, API key, or endpoint was configured.");
    }
    if (apiKey || apiUrl) {
      client = new Client({
        ...(apiKey ? { apiKey } : {}),
        ...(apiUrl ? { apiUrl } : {}),
      });
    }
  }
  return {
    enabled: true,
    client,
    projectName,
    apiKey,
    apiUrl,
    metadata: sanitizeMetadata(options?.metadata),
  };
}

/**
 * Builds an inline Pi extension factory wired to `@langchain/langsmith-pi-extension`
 * that links Pi agent, turn, LLM, and tool spans to the active LangSmith `RunTree`.
 */
export function createPiLangSmithExtension(
  options: CreatePiLangSmithExtensionOptions = {},
): ExtensionFactory {
  return async (pi) => {
    const current = tryGetCurrentRunTree();
    const client = options.client ?? current?.client;
    const project = options.projectName ?? current?.project_name ?? process.env.LANGSMITH_PROJECT ?? "noveltea-studio";
    // Isolate langsmith@0.14.0 vs langsmith-pi-extension's nested langsmith@^0.10.5 types here.
    await langsmithExtension(pi, {
      ...(client ? { client: client as unknown as NonNullable<LangSmithExtensionOptions["client"]> } : {}),
      config: {
        enabled: true,
        ...(options.apiKey ? { api_key: options.apiKey } : {}),
        ...(options.apiUrl ? { api_url: options.apiUrl } : {}),
        project,
        metadata: sanitizeMetadata(options.metadata),
      },
      getCurrentRunTree: () =>
        tryGetCurrentRunTree() as ReturnType<NonNullable<LangSmithExtensionOptions["getCurrentRunTree"]>>,
    });
  };
}

function createSuppressedRunTree(): RunTree {
  return new RunTree({
    name: "story_turn",
    run_type: "chain",
    tracingEnabled: false,
  });
}

// AsyncGeneratorWithSetup resets ALS before Pregel._streamIterator configures callbacks; a no-op
// langchain_tracer prevents CallbackManager from creating a live LangChainTracer from env vars.
const noOpLangChainTracer = {
  name: "langchain_tracer",
  awaitHandlers: false,
  ignoreLLM: true,
  ignoreChain: true,
  ignoreAgent: true,
  ignoreRetriever: true,
  ignoreCustomEvent: true,
  updateFromRunTree() {},
  getRunTreeWithTracingConfig() {
    return createSuppressedRunTree();
  },
  copy() {
    return this;
  },
};

export function createSuppressedLangGraphCallbacks(
  options?: StoryEngineTracingOptions,
): NonNullable<LangGraphRunnableConfig["callbacks"]> | undefined {
  if (options?.enabled !== false) return undefined;
  return [noOpLangChainTracer] as unknown as NonNullable<LangGraphRunnableConfig["callbacks"]>;
}

export async function traceTurnInvoke<
  TResult extends {
    commitSha?: string;
    draftSha?: string | null;
    pendingAuthorPrompt?: { kind: string } | null;
    cancelled?: boolean;
    rescueRef?: string | null;
    usage?: unknown;
  },
>(
  options: StoryEngineTracingOptions | undefined,
  request: TracedTurnRequest,
  invoke: () => Promise<TResult>,
): Promise<TResult> {
  if (options?.enabled === false) {
    return withRunTree(createSuppressedRunTree(), invoke);
  }
  const resolved = resolveTracingContext(options);
  if (!resolved.enabled) {
    return invoke();
  }
  const metadata = buildTurnMetadata(resolved.metadata, request, {
    "noveltea.turn_action": request.kind,
    ...(request.mode ? { "noveltea.mode": request.mode } : {}),
    ...(request.checkpointId ? { "noveltea.checkpoint_id": request.checkpointId } : {}),
  });
  const traced = traceable(
    async (_input: TracedTurnRequest) => invoke(),
    {
      name: "story_turn",
      run_type: "chain",
      ...(resolved.client ? { client: resolved.client } : {}),
      project_name: resolved.projectName,
      tracingEnabled: true,
      metadata,
      processInputs: (input) => ({
        ownerId: input.ownerId,
        threadId: input.threadId,
        kind: input.kind,
        ...(input.objective ? { objective: input.objective } : {}),
        ...(input.mode ? { mode: input.mode } : {}),
        ...(input.checkpointId ? { checkpointId: input.checkpointId } : {}),
      }),
      processOutputs: (output) => ({
        commitSha: output.commitSha ?? null,
        draftSha: output.draftSha ?? null,
        pendingAuthorPromptKind: output.pendingAuthorPrompt?.kind ?? null,
        cancelled: Boolean(output.cancelled),
        rescueRef: output.rescueRef ?? null,
        usage: output.usage ?? null,
      }),
    },
  );
  return traced(request);
}

export async function tracePiRun<
  TResult extends {
    calls?: number;
    tokens: number;
    tokenBreakdown?: import("./turn-budget.js").TokenBreakdown;
    costUsd?: number;
    stoppedForBudget?: string;
  },
>(
  options: StoryEngineTracingOptions | undefined,
  meta: TracedPiRunMeta,
  run: (extensions: readonly ExtensionFactory[]) => Promise<TResult>,
): Promise<TResult> {
  const resolved = resolveTracingContext(options);
  if (!resolved.enabled) {
    if (options?.enabled === false && tryGetCurrentRunTree()?.tracingEnabled === true) {
      return withRunTree(createSuppressedRunTree(), () => run([]));
    }
    return run([]);
  }
  const metadata = buildTurnMetadata(resolved.metadata, meta, {
    "noveltea.role": meta.role,
    "noveltea.session_id": meta.sessionId,
    "noveltea.commit_sha": meta.commitSha,
    ...(meta.draftSha ? { "noveltea.draft_sha": meta.draftSha } : {}),
    ...(meta.roleConfig.model ? { "noveltea.model": meta.roleConfig.model } : {}),
    ...(meta.roleConfig.thinking ? { "noveltea.thinking": meta.roleConfig.thinking } : {}),
    ...(meta.lens ? { "noveltea.lens": meta.lens } : {}),
  });
  const spanName = meta.lens ? `pi_${meta.role}:${meta.lens}` : `pi_${meta.role}`;
  const ambient = tryGetCurrentRunTree();
  const inheritAmbient = ambient?.tracingEnabled === true;
  const traced = traceable(
    async (_input: TracedPiRunMeta) => {
      const current = tryGetCurrentRunTree();
      const extension = createPiLangSmithExtension({
        client: current?.client ?? resolved.client,
        projectName: current?.project_name ?? resolved.projectName,
        apiKey: resolved.apiKey,
        apiUrl: resolved.apiUrl,
        metadata,
      });
      return run([extension]);
    },
    {
      name: spanName,
      run_type: "chain",
      ...(!inheritAmbient && resolved.client ? { client: resolved.client } : {}),
      ...(!inheritAmbient ? { project_name: resolved.projectName } : {}),
      tracingEnabled: true,
      metadata,
      processInputs: (input) => ({
        role: input.role,
        sessionId: input.sessionId,
        ...(input.roleConfig.model ? { model: input.roleConfig.model } : {}),
        ...(input.roleConfig.thinking ? { thinking: input.roleConfig.thinking } : {}),
        ...(input.lens ? { lens: input.lens } : {}),
        skillNames: [...input.skillNames],
        promptLength: input.promptLength,
      }),
      processOutputs: (output) => ({
        calls: output.calls ?? 1,
        tokens: output.tokens,
        ...(output.tokenBreakdown ? { tokenBreakdown: output.tokenBreakdown } : {}),
        ...(output.costUsd !== undefined ? { costUsd: output.costUsd } : {}),
        ...(output.stoppedForBudget ? { stoppedForBudget: output.stoppedForBudget } : {}),
      }),
    },
  );
  return traced(meta);
}
