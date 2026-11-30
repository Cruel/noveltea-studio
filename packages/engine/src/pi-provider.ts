import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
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
import type { PiRole, PiRunRequest, PiRunResult, PiRuntimeProvider } from "./pi-runtime.js";
import type { InstalledSkill } from "./skills.js";
import { exhaustedLimit, remainingBudget, type BudgetLimit, type TurnUsage } from "./turn-budget.js";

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

function safePathSegment(value: string): string {
  const clean = value.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48) || "default";
  const hash = createHash("sha256").update(value).digest("hex").slice(0, 12);
  return `${clean}-${hash}`;
}

async function buildRoleSystemAddendum(
  role: PiRole,
  skills: readonly InstalledSkill[],
): Promise<string> {
  const lines: string[] = [
    "You are operating inside NovelTea Studio's confined authoring workspace.",
    "Use ONLY the provided typed workspace tools, noveltea_narrative, and control tools. There is no shell or bash tool.",
    "All Story paths are relative to /story (do not prefix paths with /story/ when calling file tools).",
  ];

  if (role === "planner") {
    lines.push(
      "Role: Lead Story planner (read-only). Inspect current Story readiness, retrieve metrics on demand when relevant, and call exactly ONE control tool: ask_author, dispatch_units, or complete_turn.",
      "Prefer one cohesive Work unit for focused edits on an existing Story; split only when the scope or dependencies justify it. For full-Story development, dispatch bounded Milestone-sized Work units, adapting the plan to readiness and dependencies.",
      "Keep each dispatched Work unit cohesive and bounded. For final holistic review when no edits are needed and no draft is staged, dispatch review: final with reviewOnly: true; the host will run three read-only lenses and invoke a writer only if they find blockers. Include skills appropriate for potential repairs.",
      "In either Creative mode, for an underspecified new Story, use Baseline discovery to ask concise questions unless the author explicitly delegated those creative decisions. Autonomous mode governs subsequent execution, not consent. If the Story already has Foundation or the author explicitly delegated discovery, autonomous mode should ask only when genuinely blocked; otherwise dispatch bounded Work units directly.",
      "Note that noveltea CLI always reports wholeStoryMinima.design.review as 'unverified' because Editorial review is performed by the host's independent_review node; once a Work unit with review: 'final' has status: 'committed' in Plan and no new Steering arrived, call complete_turn immediately instead of dispatching another final review unit.",
    );
  } else if (role === "author") {
    lines.push(
      "Role: Story author. Author canonical Markdown records directly inside /story using write/edit/move/delete and validate with noveltea_narrative before finishing.",
      "You may freely create or edit unapproved draft records across domains to keep the Story coherent, but never silently alter authority: user-protected decisions unless the author explicitly approved them.",
      "Story file paths passed to read/write/edit/move/delete are relative to /story (e.g. 'creative-direction/main.md', 'characters/ada.md'). Always validate your staged edits with noveltea_narrative validate --summary --readiness before ending your turn.",
      "Tool contract: ONLY call ask_author if you have made ZERO file writes/edits in this turn and are genuinely blocked on author direction. NEVER call ask_author after creating, editing, moving, or deleting any file—finish your turn cleanly so the host's validation and approval gates (Foundation approval, Protected canon approval) inspect your staged draft automatically.",
    );
  } else {
    lines.push(
      "Role: Independent reviewer (read-only). Follow the review criteria in the request and record one successful submission using the provided reporting tool specified there.",
      "If the tool rejects the submission, correct the arguments and retry.",
    );
  }

  const selected = [...new Map(skills.map(skill => [skill.name, skill])).values()]
    .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  if (selected.length > 0) {
    lines.push("", "Task-selected skill methodology (already loaded; do not re-read the primary skill files).");
    for (const skill of selected) {
      lines.push("", `--- BEGIN ${skill.name} ---`, await readFile(skill.skillFile, "utf8"), `--- END ${skill.name} ---`);
    }
    lines.push("", "On-demand skill references (use the exact logical paths with read; relative references in a skill are relative to that skill):");
    for (const skill of selected) {
      for (const refPath of [...skill.referenceFiles].sort()) {
        lines.push(`- skill://${skill.name}/${relative(skill.rootDir, refPath).split(sep).join("/")}`);
      }
    }
  }

  return lines.join("\n");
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
  readonly costUsd: number;
  readonly assistantMessages: AssistantMessage[];
} {
  let tokens = 0;
  let costUsd = 0;
  const assistantMessages: AssistantMessage[] = [];

  for (const entry of entries) {
    if (entry.type === "usage") {
      tokens += usageTokens(entry.usage);
      costUsd += usageCost(entry.usage);
    } else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
      tokens += usageTokens(entry.usage);
      costUsd += usageCost(entry.usage);
    } else if (entry.type === "message") {
      if (entry.message.role === "assistant") {
        assistantMessages.push(entry.message);
        tokens += usageTokens(entry.message.usage);
        costUsd += usageCost(entry.message.usage);
      } else if (entry.message.role === "toolResult" && entry.message.usage) {
        tokens += usageTokens(entry.message.usage);
        costUsd += usageCost(entry.message.usage);
      }
    }
  }

  return { tokens, costUsd, assistantMessages };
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
          if (!isolated) return target.streamSimple(model, context, streamOptions);
          const stream = createAssistantMessageEventStream();
          void (async () => {
            try {
              // Virtual routing inside the SDK would bypass this per-request guard.
              // Pi's agent resolves routes before invoking the physical model stream.
              if (String(model.api) === "pi-virtual") throw new Error("Resolve the owner model route before streaming.");
              const auth = await resolveOwnerAuth(target, model, streamOptions?.signal);
              const requestModel = auth.auth.baseUrl ? { ...model, baseUrl: auth.auth.baseUrl } : model;
              const source = target.streamSimple(requestModel, context, { ...streamOptions, apiKey: auth.auth.apiKey,
                headers: { ...streamOptions?.headers, ...auth.auth.headers }, env: auth.env });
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
        return { calls: 0, tokens: 0, costUsd: 0 };
      }

      const initialLimit = exhaustedLimit(request.remainingBudget);
      if (initialLimit) {
        return { calls: 0, tokens: 0, costUsd: 0, stoppedForBudget: initialLimit };
      }

      const baseRuntime = await getModelRuntime(request.ownerId);
      const { provider, modelId } = parseModelSpec(request.roleConfig.model, defaultProvider, defaultModel);
      if (isolated) await requireOwnerCredential(baseRuntime, provider);
      const model = await resolveUsableModel(baseRuntime, provider, modelId);
      if (isolated) await resolveOwnerAuth(baseRuntime, model, request.signal);
      const thinkingLevel = request.roleConfig.thinking ?? defaultThinking;

      const threadSessionDir = join(
        sessionsBaseDir,
        safePathSegment(request.ownerId),
        safePathSegment(request.threadId),
      );
      await mkdir(threadSessionDir, { recursive: true });

      const systemAddendum = await buildRoleSystemAddendum(request.role, request.skills);
      const fingerprint = createHash("sha256").update(systemAddendum).digest("hex");
      const fingerprintType = "noveltea-skill-fingerprint";
      const logicalSessionDir = join(threadSessionDir, safePathSegment(request.sessionId));
      await mkdir(logicalSessionDir, { recursive: true });
      const activeFiles = (await readdir(logicalSessionDir)).filter(name => name.endsWith(".jsonl"));
      if (activeFiles.length > 1) throw new Error("Multiple active Pi transcripts for one logical session.");
      const existingSessionPath = activeFiles[0] ? join(logicalSessionDir, activeFiles[0]) : undefined;
      let sessionManager = existingSessionPath
        ? SessionManager.open(existingSessionPath, threadSessionDir, logicalSessionDir)
        : undefined;
      if (sessionManager && !sessionManager.getEntries().some(entry =>
        entry.type === "custom" && entry.customType === fingerprintType && entry.data === fingerprint)) {
        // Archive the original JSONL so benchmark and diagnostic readers still see its usage.
        const archive = join(logicalSessionDir, "invalidated");
        await mkdir(archive, { recursive: true });
        await rename(existingSessionPath!, join(archive, activeFiles[0]!));
        sessionManager = undefined;
      }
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

      const wrappedRuntime = wrapModelRuntimeForRun(
        baseRuntime,
        checkBudgetBeforeCall,
        () => {
          callsStarted++;
        },
        isolated,
      );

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
        extensionFactories: [...request.extensions, guardExtension],
        noSkills: true,
        skillsOverride: () => ({ skills: [], diagnostics: [] }),
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        agentsFilesOverride: () => ({ agentsFiles: [] }),
        systemPromptOverride: () => undefined,
        appendSystemPromptOverride: () => [systemAddendum],
      });
      await loader.reload();

      // A control decision is authoritative only after the tool and its host guard
      // succeed. Serialize mixed batches so the first accepted decision wins and
      // no Story mutation can run after an accepted author question.
      let acceptedControl = false;
      const controlNames = new Set(["ask_author", "dispatch_units", "complete_turn", "submit_review"]);
      const mutationNames = new Set(["write", "edit", "move", "delete"]);
      const customTools = request.tools.map((tool) => {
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
          await session.prompt(request.prompt, { expandPromptTemplates: false });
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

      return resultUsage;
    },
  };
}
