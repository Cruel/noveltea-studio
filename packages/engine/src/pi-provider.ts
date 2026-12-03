import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, rename } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  createAssistantMessageEventStream,
  type Api,
  type AuthResult,
  type AssistantMessage,
  type Context,
  type Model,
  type ModelsSimpleStreamOptions,
  type ThinkingLevel,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { applyCodexSharedCachePolicy, type CodexCacheIdentityContext } from "./pi-codex-cache.js";
import type { PiRunRequest, PiRunResult, PiRuntimeProvider } from "./pi-runtime.js";
import { buildRoleMethodology, methodologyFromOverride, VIRTUAL_STORY_CWD } from "./pi-methodology.js";
import { addTokenBreakdowns, emptyTokenBreakdown, exhaustedLimit, remainingBudget, validTokenBreakdown, type BudgetLimit, type TokenBreakdown, type TurnUsage } from "./turn-budget.js";

export type PiThinkingLevel = ThinkingLevel | "off";

export interface PiRuntimeProviderOptions {
  /**
   * Optional ModelRuntime instance or per-owner factory.
   * Defaults to local Pi credentials / environment auth via `ModelRuntime.create()`.
   */
  readonly modelRuntime?: ModelRuntime | ((ownerId: string) => ModelRuntime | Promise<ModelRuntime>);
  /** Pi agent config directory used for local auth when `modelRuntime` is omitted. */
  readonly agentDir?: string;
  /**
   * Require an explicitly injected per-owner runtime factory; reject ambient provider credentials.
   * The trusted caller must construct it with owner-scoped credential storage and
   * modelsPath: null (not the host Pi auth/models files).
   */
  readonly suppressAmbientHostCredentials?: boolean;
  /** Directory where per-owner/per-thread Pi `.jsonl` sessions are stored for session reuse. */
  readonly sessionsDir?: string;
  /** Default provider prefix when a role model omits `<provider>/`. Defaults to `"openai-codex"`. */
  readonly defaultProvider?: string;
  /** Default model spec (`<provider>/<model>` or `<model>`) when a role omits `model`. */
  readonly defaultModel?: string;
  /** Default thinking level when a role omits `thinking`. Defaults to `"medium"`. */
  readonly defaultThinking?: PiThinkingLevel;
  /** Enable Pi's built-in retries for transient transport/rate-limit errors. Defaults to `true`. */
  readonly retryEnabled?: boolean;
  /**
   * Codex prompt-cache identity policy for `openai-codex-responses` models.
   * - `"shared"` (default): derives a deterministic provider cache key from owner/credential scope,
   *   physical model, leading declared tool schema, primed methodology, and reasoning effort, and
   *   uses stateless SSE transport so independent/concurrent sessions never share WebSocket continuation state.
   * - `"session"`: retains Pi's default per-session UUID key and transport behavior (useful for A/B baselines).
   */
  readonly codexPromptCache?: "shared" | "session";
}

const DEFAULT_PROVIDER = "openai-codex";
const DEFAULT_MODEL = "openai-codex/gpt-6.2-sol";
const DEFAULT_THINKING: PiThinkingLevel = "medium";
export function parseModelSpec(
  spec: string | undefined,
  defaultProvider = DEFAULT_PROVIDER,
  defaultModel = DEFAULT_MODEL,
): { readonly provider: string; readonly modelId: string } {
  const raw = (spec?.trim() || defaultModel.trim());
  if (!raw) {
    throw new Error("Pi model configuration is empty.");
  }
  const slash = raw.indexOf("/");
  if (slash > 0 && slash < raw.length - 1) {
    return {
      provider: raw.slice(0, slash),
      modelId: raw.slice(slash + 1),
    };
  }
  if (slash >= 0) {
    throw new Error(`Invalid Pi model specification "${raw}". Expected "<provider>/<model>" or "<model>".`);
  }
  return { provider: defaultProvider, modelId: raw };
}

export function piSessionPathSegment(value: string): string {
  const clean = value.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48) || "default";
  const hash = createHash("sha256").update(value).digest("hex").slice(0, 12);
  return `${clean}-${hash}`;
}

function emptyUsageRecord() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function abortedAssistantMessage(model: Model<Api>): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: emptyUsageRecord(),
    stopReason: "aborted",
    timestamp: Date.now(),
  };
}

function usageTokens(usage: AssistantMessage["usage"] | undefined): number {
  if (!usage) return 0;
  if (typeof usage.totalTokens === "number" && usage.totalTokens > 0) {
    return usage.totalTokens;
  }
  return (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
}

function usageCost(usage: AssistantMessage["usage"] | undefined): number {
  return typeof usage?.cost?.total === "number" && Number.isFinite(usage.cost.total)
    ? usage.cost.total
    : 0;
}

function sumNewSessionEntries(entries: ReturnType<SessionManager["getEntries"]>): {
  readonly tokens: number;
  readonly tokenBreakdown?: TokenBreakdown;
  readonly costUsd: number;
  readonly assistantMessages: AssistantMessage[];
} {
  let tokens = 0;
  let tokenBreakdown: TokenBreakdown | undefined = emptyTokenBreakdown;
  let costUsd = 0;
  const assistantMessages: AssistantMessage[] = [];

  function add(usage: AssistantMessage["usage"] | undefined) {
    const count = usageTokens(usage);
    tokenBreakdown = addTokenBreakdowns({ tokens, tokenBreakdown }, {
      tokens: count,
      tokenBreakdown: validTokenBreakdown(count, usage),
    });
    tokens += count;
    costUsd += usageCost(usage);
  }

  for (const entry of entries) {
    if (entry.type === "usage") {
      add(entry.usage);
    } else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
      add(entry.usage);
    } else if (entry.type === "message") {
      if (entry.message.role === "assistant") {
        assistantMessages.push(entry.message);
        add(entry.message.usage);
      } else if (entry.message.role === "toolResult" && entry.message.usage) {
        add(entry.message.usage);
      }
    }
  }

  return { tokens, tokenBreakdown, costUsd, assistantMessages };
}

async function resolveUsableModel(
  modelRuntime: ModelRuntime,
  provider: string,
  modelId: string,
): Promise<Model<Api>> {
  const model = modelRuntime.getModel(provider, modelId);
  if (!model) {
    throw new Error(
      `Pi does not recognize model "${provider}/${modelId}". Run "pi --list-models" to select a supported provider/model.`,
    );
  }

  let available: readonly Model<Api>[];
  try {
    available = await modelRuntime.getAvailable(provider);
  } catch {
    throw new Error(
      `Pi could not verify credentials for provider "${provider}". Run "pi /login" or configure a supported API key.`,
    );
  }

  if (!available.some((candidate) => candidate.id === modelId)) {
    throw new Error(
      `No usable Pi credential for "${provider}/${modelId}". Run "pi /login" or configure a supported API key.`,
    );
  }

  return model;
}

async function requireOwnerCredential(runtime: ModelRuntime, provider: string) {
  if (!(await runtime.listCredentials()).some(credential => credential.providerId === provider)) {
    throw new Error(`No usable Pi credential for owner provider "${provider}".`);
  }
}

/** Only an explicitly stored credential may authorize an isolated request. */
export function isOwnerPiAuth(auth: AuthResult | undefined): auth is AuthResult {
  if (!auth || (auth.source !== "stored credential" && auth.source !== "OAuth")) return false;
  return Boolean(auth.auth.apiKey || Object.entries(auth.auth.headers ?? {}).some(([name, value]) =>
    ["authorization", "x-api-key"].includes(name.toLowerCase()) && Boolean(value)));
}

async function resolveOwnerAuth(
  runtime: ModelRuntime,
  model: string | Model<Api>,
  signal?: AbortSignal,
) {
  const provider = typeof model === "string" ? model : model.provider;
  await requireOwnerCredential(runtime, provider);
  // Pi exposes separate string and model overloads, so narrow before invoking.
  const auth = await (typeof model === "string"
    ? runtime.getAuth(model, { signal })
    : runtime.getAuth(model, { signal })).catch(() => undefined);
  if (!isOwnerPiAuth(auth)) {
    throw new Error(`No usable Pi credential for owner provider "${provider}".`);
  }
  return auth;
}

function wrapModelRuntimeForRun(
  base: ModelRuntime,
  checkBeforeCall: () => { readonly allow: true } | { readonly allow: false; readonly limit?: BudgetLimit },
  onCallStarted: () => void,
  isolated: boolean,
  codexCache: CodexCacheIdentityContext,
  ambientScope: { readonly authSource: string; readonly baseUrl?: string },
): ModelRuntime {
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (isolated && prop === "getAuth") {
        return async (model: string | Model<Api>, overrides?: Parameters<ModelRuntime["getAuth"]>[1]) => {
          return resolveOwnerAuth(target, model, overrides?.signal);
        };
      }
      if (prop === "streamSimple") {
        return (model: Model<Api>, context: Context, streamOptions?: ModelsSimpleStreamOptions) => {
          const decision = checkBeforeCall();
          if (!decision.allow) {
            const stream = createAssistantMessageEventStream();
            const aborted = abortedAssistantMessage(model);
            stream.push({ type: "error", reason: "aborted", error: aborted });
            stream.end(aborted);
            return stream;
          }
          onCallStarted();
          if (!isolated) {
            const effectiveOptions = applyCodexSharedCachePolicy(
              codexCache,
              model,
              context,
              streamOptions,
              "ambient",
              ambientScope.authSource,
              ambientScope.baseUrl ?? model.baseUrl,
            );
            return target.streamSimple(model, context, effectiveOptions);
          }
          const stream = createAssistantMessageEventStream();
          void (async () => {
            try {
              // Virtual routing inside the SDK would bypass this per-request guard.
              // Pi's agent resolves routes before invoking the physical model stream.
              if (String(model.api) === "pi-virtual") throw new Error("Resolve the owner model route before streaming.");
              const auth = await resolveOwnerAuth(target, model, streamOptions?.signal);
              const requestModel = auth.auth.baseUrl ? { ...model, baseUrl: auth.auth.baseUrl } : model;
              const effectiveOptions = applyCodexSharedCachePolicy(
                codexCache,
                requestModel,
                context,
                streamOptions,
                "isolated",
                auth.source ?? "isolated",
                requestModel.baseUrl,
              );
              const source = target.streamSimple(requestModel, context, {
                ...effectiveOptions,
                apiKey: auth.auth.apiKey,
                headers: { ...effectiveOptions?.headers, ...auth.auth.headers },
                env: auth.env,
              });
              // Provider diagnostics and error bodies can echo request headers or
              // credential values. Never persist them in an isolated Pi session.
              const sanitize = (message: AssistantMessage): AssistantMessage => {
                const clean = { ...message };
                delete clean.diagnostics;
                if (clean.errorMessage !== undefined) clean.errorMessage = "Owner Pi credential or request unavailable.";
                return clean;
              };
              for await (const event of source) {
                if (event.type === "error") stream.push({ ...event, error: sanitize(event.error) });
                else if (event.type === "done") stream.push({ ...event, message: sanitize(event.message) });
                else stream.push({ ...event, partial: sanitize(event.partial) });
              }
              stream.end(sanitize(await source.result()));
            } catch {
              const error = { ...abortedAssistantMessage(model), stopReason: "error" as const, errorMessage: "Owner Pi credential or request unavailable." };
              stream.push({ type: "error", reason: "error", error });
              stream.end(error);
            }
          })();
          return stream;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * Creates a real PiRuntimeProvider backed by `@earendil-works/pi-coding-agent` and `@earendil-works/pi-ai`.
 *
 * Uses local Pi credentials/env auth by default (Milestone 0) and accepts a per-owner
 * `modelRuntime` factory seam for Milestone 1 multi-user credentials.
 */
export function createPiRuntimeProvider(options: PiRuntimeProviderOptions = {}): PiRuntimeProvider {
  const isolated = options.suppressAmbientHostCredentials === true;
  if (isolated && (typeof options.modelRuntime !== "function" || !options.sessionsDir)) {
    throw new Error("Suppressed ambient Pi credentials require an owner ModelRuntime factory and explicit sessionsDir.");
  }
  const agentDir = isolated ? resolve(options.sessionsDir!, "isolated-agent-config") : options.agentDir ?? getAgentDir();
  const defaultProvider = options.defaultProvider ?? DEFAULT_PROVIDER;
  const defaultModel = options.defaultModel ?? DEFAULT_MODEL;
  const defaultThinking = options.defaultThinking ?? DEFAULT_THINKING;
  const retryEnabled = options.retryEnabled ?? true;
  const codexSharedCache = (options.codexPromptCache ?? "shared") === "shared";
  const sessionsBaseDir = options.sessionsDir
    ? resolve(options.sessionsDir)
    : join(agentDir, "noveltea-studio-sessions");

  let sharedRuntimePromise: Promise<ModelRuntime> | undefined;
  const runtimeOwners = new WeakMap<ModelRuntime, string>();

  async function getModelRuntime(ownerId: string): Promise<ModelRuntime> {
    if (typeof options.modelRuntime === "function") {
      const runtime = await options.modelRuntime(ownerId);
      if (isolated) {
        const existingOwner = runtimeOwners.get(runtime);
        if (existingOwner !== undefined && existingOwner !== ownerId) {
          throw new Error("An isolated Pi ModelRuntime cannot be shared between owners.");
        }
        runtimeOwners.set(runtime, ownerId);
      }
      return runtime;
    }
    if (options.modelRuntime) {
      return options.modelRuntime;
    }
    sharedRuntimePromise ??= ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      refreshOnCreate: false,
    }).catch((error) => {
      sharedRuntimePromise = undefined;
      throw error;
    });
    return sharedRuntimePromise;
  }

  return {
    async run(request: PiRunRequest): Promise<PiRunResult> {
      if (request.signal.aborted) {
        return { calls: 0, tokens: 0, tokenBreakdown: emptyTokenBreakdown, costUsd: 0 };
      }

      const initialLimit = exhaustedLimit(request.remainingBudget);
      if (initialLimit) {
        return { calls: 0, tokens: 0, tokenBreakdown: emptyTokenBreakdown, costUsd: 0, stoppedForBudget: initialLimit };
      }

      const baseRuntime = await getModelRuntime(request.ownerId);
      const { provider, modelId } = parseModelSpec(request.roleConfig.model, defaultProvider, defaultModel);
      if (isolated) await requireOwnerCredential(baseRuntime, provider);
      const model = await resolveUsableModel(baseRuntime, provider, modelId);
      if (isolated) await resolveOwnerAuth(baseRuntime, model, request.signal);
      const ambientAuth = isolated
        ? undefined
        : await baseRuntime.getAuth?.(model, { signal: request.signal }).catch(() => undefined);
      const thinkingLevel = request.roleConfig.thinking ?? defaultThinking;

      const threadSessionDir = join(
        sessionsBaseDir,
        piSessionPathSegment(request.ownerId),
        piSessionPathSegment(request.threadId),
      );
      await mkdir(threadSessionDir, { recursive: true });

      const rawOverride = request.plannerBoundary?.systemAddendum ?? request.systemAddendum;
      const methodology =
        request.methodology && (rawOverride === undefined || rawOverride === request.methodology.fullPrompt)
          ? request.methodology
          : rawOverride !== undefined
            ? methodologyFromOverride(request.role, rawOverride)
            : await buildRoleMethodology(request.role, request.skills);
      const fingerprint = methodology.fullFingerprint;
      const fingerprintType = "noveltea-skill-fingerprint";
      const logicalSessionDir = join(threadSessionDir, piSessionPathSegment(request.sessionId));
      await mkdir(logicalSessionDir, { recursive: true });
      const activeFiles = (await readdir(logicalSessionDir)).filter(name => name.endsWith(".jsonl"));
      if (activeFiles.length > 1) throw new Error("Multiple active Pi transcripts for one logical session.");
      const existingSessionPath = activeFiles[0] ? join(logicalSessionDir, activeFiles[0]) : undefined;
      let sessionManager = existingSessionPath
        ? SessionManager.open(existingSessionPath, threadSessionDir, logicalSessionDir)
        : undefined;
      const plannerAnchor = request.plannerBoundary?.previousId;
      const boundaryType = "noveltea-planner-boundary";
      if (plannerAnchor) {
        // A crash may have appended an unacknowledged planning attempt. Only
        // the branch ending at the graph's last acknowledged decision is safe.
        const anchor = sessionManager?.getEntries().find(entry =>
          entry.type === "custom" && entry.customType === boundaryType && entry.data === plannerAnchor);
        if (!anchor || !sessionManager) throw new Error("Checkpointed planner transcript anchor is missing.");
        sessionManager.branch(anchor.id);
        if (!sessionManager.getBranch().some(entry =>
          entry.type === "custom" && entry.customType === fingerprintType && entry.data === fingerprint)) {
          throw new Error("Checkpointed planner transcript methodology does not match.");
        }
      }
      if (sessionManager && !sessionManager.getEntries().some(entry =>
        entry.type === "custom" && entry.customType === fingerprintType && entry.data === fingerprint)) {
        // Archive the original JSONL so benchmark and diagnostic readers still see its usage.
        const archive = join(logicalSessionDir, "invalidated");
        await mkdir(archive, { recursive: true });
        await rename(existingSessionPath!, join(archive, activeFiles[0]!));
        sessionManager = undefined;
      }
      const freshSession = !sessionManager;
      const runTools = freshSession ? request.fullPromptFallbackTools ?? request.tools : request.tools;
      if (!sessionManager) {
        // A logical writer session survives graph checkpoints, but a methodology revision
        // starts a genuinely new SDK session and cache identity.
        sessionManager = SessionManager.create(threadSessionDir, logicalSessionDir, { id: randomUUID() });
        sessionManager.appendCustomEntry(fingerprintType, fingerprint);
      }
      const startEntryCount = sessionManager.getEntries().length;

      const runStarted = performance.now();
      let callsStarted = 0;
      let stoppedForBudget: BudgetLimit | undefined;

      const currentDeltaUsage = (): TurnUsage => {
        const delta = sumNewSessionEntries(sessionManager.getEntries().slice(startEntryCount));
        return {
          calls: callsStarted,
          tokens: delta.tokens,
          tokenBreakdown: delta.tokenBreakdown,
          costUsd: delta.costUsd,
          elapsedMs: performance.now() - runStarted,
        };
      };

      const checkBudgetBeforeCall = (): { readonly allow: true } | { readonly allow: false; readonly limit?: BudgetLimit } => {
        if (request.signal.aborted) {
          return { allow: false };
        }
        const remaining = remainingBudget(request.remainingBudget, currentDeltaUsage());
        const limit = exhaustedLimit(remaining);
        if (limit) {
          stoppedForBudget ??= limit;
          return { allow: false, limit };
        }
        return { allow: true };
      };

      const credentialScopeTag = isolated
        ? "isolated-vault"
        : `agent-dir:${resolve(agentDir)}${options.modelRuntime ? ":injected" : ""}`;

      const wrappedRuntime = wrapModelRuntimeForRun(
        baseRuntime,
        checkBudgetBeforeCall,
        () => {
          callsStarted++;
        },
        isolated,
        {
          enabled: codexSharedCache,
          retryEnabled,
          ownerId: request.ownerId,
          credentialScopeTag,
          localSessionId: sessionManager.getSessionId(),
          primedMethodologyFingerprint: methodology.primedFingerprint,
          fallbackTools: runTools,
        },
        {
          authSource: ambientAuth?.source ?? "ambient",
          baseUrl: ambientAuth?.auth?.baseUrl,
        },
      );

      // Pin the prompt's `<cwd>` section to the constant virtual `/story` root so host
      // filesystem paths and Thread IDs never enter the provider system prompt prefix.
      const promptNormalizationExtension: ExtensionFactory = (pi) => {
        pi.on("before_agent_start", (event) => {
          event.systemPromptOptions.cwd = VIRTUAL_STORY_CWD;
        });
      };

      const guardExtension: ExtensionFactory = (pi) => {
        pi.on("tool_call", () => {
          if (request.signal.aborted) {
            return { block: true, reason: "Turn aborted by host." };
          }
          if (stoppedForBudget) {
            return { block: true, reason: `Turn paused for ${stoppedForBudget} budget limit.` };
          }
          return undefined;
        });
      };

      const settingsManager = SettingsManager.inMemory({
        defaultThinkingLevel: thinkingLevel,
        cacheWarming: "off",
        retry: { enabled: retryEnabled, maxRetries: 3, baseDelayMs: 2000 },
      });

      const loader = new DefaultResourceLoader({
        cwd: threadSessionDir,
        agentDir,
        settingsManager,
        noExtensions: true,
        disabledBuiltinExtensions: ["mcp"],
        extensionFactories: [promptNormalizationExtension, ...request.extensions, guardExtension],
        noSkills: true,
        skillsOverride: () => ({ skills: [], diagnostics: [] }),
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        agentsFilesOverride: () => ({ agentsFiles: [] }),
        systemPromptOverride: () => methodology.primedPrefix,
        appendSystemPromptOverride: () => (methodology.specialistSuffix ? [methodology.specialistSuffix] : []),
      });
      await loader.reload();

      // A control decision is authoritative only after the tool and its host guard
      // succeed. Serialize mixed batches so the first accepted decision wins and
      // no Story mutation can run after an accepted author question.
      let acceptedControl = false;
      const controlNames = new Set(["ask_author", "dispatch_units", "complete_turn", "submit_review"]);
      const mutationNames = new Set(["write", "edit", "move", "delete"]);
      const customTools = runTools.map((tool) => {
        if (!controlNames.has(tool.name)) return tool;
        return {
          ...tool,
          executionMode: "sequential" as const,
          async execute(...args: Parameters<typeof tool.execute>) {
            if (acceptedControl) throw new Error("A control decision has already been recorded.");
            const result = await tool.execute(...args);
            if (result.terminate === true && !result.isError) acceptedControl = true;
            return result;
          },
        };
      });
      const { session } = await createAgentSession({
        modelRuntime: wrappedRuntime,
        model,
        thinkingLevel,
        cwd: threadSessionDir,
        agentDir,
        resourceLoader: loader,
        settingsManager,
        sessionManager,
        noTools: "all",
        tools: customTools.map((tool) => tool.name),
        customTools,
      });

      const beforeToolCall = session.agent.beforeToolCall;
      session.agent.beforeToolCall = async (call, signal) => {
        const blocked = await beforeToolCall?.(call, signal);
        if (blocked?.block) return blocked;
        if (acceptedControl && (controlNames.has(call.toolCall.name) || mutationNames.has(call.toolCall.name))) {
          return { block: true, reason: "A control decision has already been recorded." };
        }
        return blocked;
      };

      // Pi's terminate flag stops only batches where every result opts in.
      // Finish a mixed batch after all results (including errors) are persisted,
      // preserving the SDK's session bookkeeping and boundary extensions.
      const finishTurn = session.agent.finishTurn;
      session.agent.finishTurn = async (turn, signal) => {
        const decision = await finishTurn?.(turn, signal);
        return acceptedControl ? { action: "end" } : decision ?? undefined;
      };

      // Apply explicit model & thinking level even when reopening a persisted session.
      if (session.model?.provider !== model.provider || session.model?.id !== model.id) {
        await session.setModel(model);
      }
      if (session.thinkingLevel !== thinkingLevel) {
        session.setThinkingLevel(thinkingLevel);
      }

      let abortSettled: Promise<void> | undefined;
      const onAbort = () => {
        abortSettled = session.abort();
      };
      request.signal.addEventListener("abort", onAbort, { once: true });

      let promptError: unknown;
      try {
        if (!request.signal.aborted) {
          await session.prompt(freshSession ? request.fullPromptFallback ?? request.prompt : request.prompt, { expandPromptTemplates: false });
        }
      } catch (error) {
        promptError = error;
      } finally {
        request.signal.removeEventListener("abort", onAbort);
        if (abortSettled) {
          await abortSettled.catch(() => {});
        }
        await session.waitForIdle().catch(() => {});
        session.dispose();
        await baseRuntime.settleCredentialWrites?.().catch(() => {});
      }

      const delta = sumNewSessionEntries(sessionManager.getEntries().slice(startEntryCount));
      const resultUsage = {
        calls: callsStarted,
        tokens: delta.tokens,
        tokenBreakdown: delta.tokenBreakdown,
        costUsd: delta.costUsd,
      };

      if (stoppedForBudget) {
        return { ...resultUsage, stoppedForBudget };
      }
      if (request.signal.aborted) {
        return resultUsage;
      }
      if (promptError) {
        // Never rethrow raw provider SDK errors that might contain tokens, headers, or payloads.
        throw new Error(
          `Pi ${request.role} session failed for "${model.provider}/${model.id}". Check Pi credentials, model access, and network connectivity.`,
        );
      }

      const lastAssistant = delta.assistantMessages.at(-1);
      if (lastAssistant && (lastAssistant.stopReason === "error" || lastAssistant.stopReason === "aborted")) {
        throw new Error(
          `Pi ${request.role} did not complete for "${model.provider}/${model.id}" (${lastAssistant.stopReason}). Check Pi credentials, model access, and quota.`,
        );
      }

      if (request.plannerBoundary && acceptedControl) {
        sessionManager.appendCustomEntry(boundaryType, request.plannerBoundary.id);
      }
      return resultUsage;
    },
  };
}
