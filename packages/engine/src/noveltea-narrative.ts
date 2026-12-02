import { repositorySubprocessEnv } from "./subprocess-env.js";
import { execFile as execFileCallback } from "node:child_process";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { assertSafeGitRef, truncateUtf8Bytes } from "./fs-utils.js";

const execFile = promisify(execFileCallback);

export const NOVELTEA_NARRATIVE_SUBCOMMANDS = [
  "validate",
  "readiness",
  "context",
  "metrics",
  "help",
] as const;

export type NovelteaNarrativeSubcommand = (typeof NOVELTEA_NARRATIVE_SUBCOMMANDS)[number];

/** Agent-visible contract, deliberately narrower than the trusted native CLI. */
const READINESS_FLAGS = "[--stage <foundation|architecture|interactive|composition|review>] [--view <design|approved>] [--milestone <milestone-id>]... (up to 16 unique Milestones)";
const READINESS_DETAIL = "--detail obligations [--id <subject-id>] (zero or one --milestone) or --detail outstanding [--id <record-id>] (no --milestone)";
export const NARRATIVE_FLAG_GUIDE = {
  validate: `[--base <verified-commit>] [--position <narrative-position-id>]... (up to 16 unique positions) [--readiness ${READINESS_FLAGS}]; instead of --position use --detail event|milestone-routes|puzzle --id <typed-id>, or with --base use --detail impact-index or --detail impact --id <record-id>; with --readiness use ${READINESS_DETAIL}`,
  readiness: `${READINESS_FLAGS}; ${READINESS_DETAIL}`,
  context: "--kind <dialogue|event|character|puzzle|milestone|review> [--id <typed-id>]... (up to 32 IDs) [--position <narrative-position-id>] [--scope <focused|related>]; without --id or --position only --kind review is valid",
  metrics: "compact by default; --detail route-index [--id <event-or-branch-id>], --detail route --id <route-fingerprint>, or --detail budget [--id <dimension-or-route-id>]",
  help: "[validate|readiness|context|metrics]",
} as const satisfies Record<NovelteaNarrativeSubcommand, string>;

const AGENT_FLAGS = {
  validate: ["--base", "--position", "--readiness", "--stage", "--view", "--milestone", "--detail", "--id"],
  readiness: ["--stage", "--view", "--milestone", "--detail", "--id"],
  context: ["--kind", "--id", "--position", "--scope"],
  metrics: ["--detail", "--id"],
} as const;

const ENUM_VALUES: Readonly<Record<string, readonly string[]>> = {
  "--stage": ["foundation", "architecture", "interactive", "composition", "review"],
  "--view": ["design", "approved"],
  "--kind": ["dialogue", "event", "character", "puzzle", "milestone", "review"],
  "--scope": ["focused", "related"],
};

function agentArgumentError(message: string): never {
  throw new Error(`Invalid narrative argument: ${message}. Use compact reports or targeted --detail queries; use help for supported flags.`);
}

/** Normalize only known flags; no native flag passthrough or model-controlled trust switch. */
export function validateAgentNarrativeRequest(request: NovelteaNarrativeRequest): NovelteaNarrativeRequest {
  const subcommand = request.subcommand;
  if (!NOVELTEA_NARRATIVE_SUBCOMMANDS.includes(subcommand)) agentArgumentError("unsupported subcommand");
  const raw = request.args ?? [];
  if (!Array.isArray(raw) || raw.some(token => typeof token !== "string" || !token || token.includes("\0"))) {
    agentArgumentError("args must be nonempty, non-null strings");
  }
  // Check all tokens before allowing help or stripping compatibility prefixes.
  if (raw.some(token => /^--full(?:[=\s]|$)/i.test(token.trim()))) {
    agentArgumentError("full reports are reserved for trusted host consumers");
  }
  const args = raw.filter(token => token !== "--json" && token !== "--no-daemon");
  if (subcommand === "help") {
    if (["--help", "-h"].includes(args.at(-1) ?? "")) args.pop();
    if (args.length > 1 || (args.length && !ALLOWED_NON_HELP_SUBCOMMANDS.has(args[0]!))) {
      agentArgumentError("help accepts at most one supported subcommand");
    }
    return { subcommand, args };
  }
  if (HARMLESS_STORY_PREFIXES.has(args[0] ?? "")) args.shift();
  if (args.length === 1 && ["--help", "-h"].includes(args[0]!)) {
    return { subcommand: "help", args: [subcommand] };
  }

  const allowed: readonly string[] = AGENT_FLAGS[subcommand];
  const values = new Map<string, string[]>();
  const normalized: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    const eq = token.indexOf("=");
    const flag = eq < 0 ? token : token.slice(0, eq);
    if (!allowed.includes(flag)) agentArgumentError(`unsupported flag or positional argument "${flag}" for ${subcommand}`);
    const previous = values.get(flag) ?? [];
    const repeatable = flag === "--milestone" ||
      (flag === "--position" && subcommand === "validate") ||
      (flag === "--id" && subcommand === "context");
    if (previous.length && !repeatable) agentArgumentError(`duplicate flag "${flag}"`);
    if (flag === "--readiness") {
      if (eq >= 0) agentArgumentError(`flag "${flag}" takes no value`);
      values.set(flag, [""]);
      normalized.push(flag);
      continue;
    }
    const value = eq < 0 ? args[++i] : token.slice(eq + 1);
    if (!value || value.startsWith("-") || value.trim() !== value || /\s/.test(value)) {
      agentArgumentError(`flag "${flag}" requires one value`);
    }
    if (flag === "--base") assertSafeGitRef(value, "--base ref");
    else if (isPathLikeToken(value) && !(subcommand === "metrics" && flag === "--id" && isBranchSelectorId(value))) agentArgumentError(`path-like value for "${flag}"`);
    if (ENUM_VALUES[flag] && !ENUM_VALUES[flag].includes(value)) agentArgumentError(`invalid value for "${flag}"`);
    if (["--position", "--milestone"].includes(flag) && previous.includes(value)) agentArgumentError(`duplicate value for "${flag}"`);
    values.set(flag, [...previous, value]);
    normalized.push(flag, value);
  }

  const has = (flag: string) => values.has(flag);
  const first = (flag: string) => values.get(flag)?.[0];
  const count = (flag: string) => values.get(flag)?.length ?? 0;
  const detail = first("--detail");
  const readiness = subcommand === "readiness" || has("--readiness");
  if (first("--id")?.includes("/") && detail !== "route-index") agentArgumentError("branch IDs are only accepted by route-index");
  if (subcommand === "validate" && !readiness && ["--stage", "--view", "--milestone"].some(has)) {
    agentArgumentError("readiness flags require --readiness");
  }
  if (subcommand === "context") {
    if (!has("--kind") || (!has("--id") && !has("--position") && first("--kind") !== "review")) {
      agentArgumentError("context requires --kind and an ID or position (except whole-Story review)");
    }
    if (count("--id") > 32) agentArgumentError("context accepts at most 32 IDs");
  } else {
    if (has("--id") && !detail) agentArgumentError("--id requires --detail");
    if (detail && has("--position")) agentArgumentError("--detail and --position are incompatible");
    if (count("--position") > 16) agentArgumentError("validate accepts at most 16 unique positions");
    if (count("--milestone") > 16) agentArgumentError("readiness accepts at most 16 unique Milestones");
    if (detail) {
      const kinds = subcommand === "metrics" ? ["route-index", "route", "budget"]
        : readiness ? ["obligations", "outstanding"]
        : ["event", "milestone-routes", "puzzle", "impact-index", "impact"];
      if (!kinds.includes(detail)) agentArgumentError(`unsupported detail kind "${detail}" for this query`);
      if (["route", "event", "milestone-routes", "puzzle", "impact"].includes(detail) && !has("--id")) {
        agentArgumentError(`--detail ${detail} requires --id`);
      }
      if (["impact-index", "impact"].includes(detail) && !has("--base")) agentArgumentError("impact detail requires --base");
      if (detail === "impact-index" && has("--id")) agentArgumentError("impact-index takes no --id");
      if (detail === "outstanding" && has("--milestone")) agentArgumentError("outstanding takes no --milestone");
      if (detail === "obligations" && count("--milestone") > 1) agentArgumentError("obligations accepts at most one --milestone");
    }
  }
  return { subcommand, args: normalized };
}

function agentRecoveryHint(request: NovelteaNarrativeRequest): string {
  switch (request.subcommand) {
    case "metrics": return "Use --detail route-index --id <event-or-branch-id>, --detail route --id <fingerprint>, or --detail budget --id <dimension-or-route-id>.";
    case "validate": return request.args?.includes("--readiness")
      ? "Use --detail obligations --id <subject-id> or one --milestone, or --detail outstanding --id <record-id>."
      : "Use --detail event, milestone-routes, puzzle or impact with one record ID (--id); for predicate state use one --position. If still oversized inspect the relevant Story records.";
    case "readiness": return "Use --detail obligations --id <subject-id> or one --milestone, or --detail outstanding --id <record-id>.";
    case "context": return "Use one --id or --position and --scope focused.";
    case "help": return "Request help for one subcommand.";
  }
}

function truncationHint(request: NovelteaNarrativeRequest): string {
  const args = request.args ?? [];
  if (request.subcommand === "help" || args.includes("--help") || args.includes("-h")) {
    return "request help for an individual subcommand if available";
  }
  switch (request.subcommand) {
    case "validate":
    case "readiness":
    case "metrics":
      return args.includes("--full")
        ? "re-run without --full to keep output compact"
        : "compact output still exceeds the limit; inspect relevant Story records directly";
    case "context":
      return "narrow the request with --id <typed-id> or --position <narrative-position-id> and --scope focused";
  }
}

export interface NovelteaNarrativeRequest {
  readonly subcommand: NovelteaNarrativeSubcommand;
  readonly args?: readonly string[];
}

export interface NovelteaNarrativeOptions {
  readonly storyRoot: string;
  readonly binary?: string;
  readonly maxOutputBytes?: number;
  readonly timeoutMs?: number;
  readonly cwd?: string;
  readonly signal?: AbortSignal;
}

export interface NovelteaNarrativeResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly output: string;
  readonly truncated: boolean;
  readonly commandArgs: readonly string[];
}

export const DEFAULT_NARRATIVE_MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const EXEC_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

const VALID_FLAG_TOKEN_PATTERN = /^--?[a-zA-Z0-9][a-zA-Z0-9-]*(?:=.*)?$/;
const HARMLESS_STORY_PREFIXES = new Set([
  "story",
  "./story",
  "/story",
  "story/",
  "./story/",
  "/story/",
]);
const BOOLEAN_FLAGS = new Set([
  "--full",
  "--readiness",
  "--help",
  "-h",
  "--no-daemon",
  "--json",
]);
const ALLOWED_NON_HELP_SUBCOMMANDS = new Set<string>([
  "validate",
  "readiness",
  "context",
  "metrics",
]);

// A native route branch identity is not a filesystem path.
function isBranchSelectorId(value: string): boolean {
  return /^event\.[a-zA-Z0-9_.-]+#[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(value) && !value.includes("..");
}

function isPathLikeToken(token: string): boolean {
  return (
    token.includes("\0") ||
    token.includes("/") ||
    token.includes("\\") ||
    token.includes("..") ||
    token.startsWith("~")
  );
}

function assertNotBlockedFlag(token: string): void {
  if (
    token === "coverage" ||
    token === "--project" ||
    token.startsWith("--project=") ||
    token === "--test-report" ||
    token.startsWith("--test-report=")
  ) {
    throw new Error(`Argument "${token}" is not permitted by noveltea_narrative.`);
  }
}

function buildCommandArgs(
  request: NovelteaNarrativeRequest,
  pinnedStoryRoot: string,
): string[] {
  if (
    !NOVELTEA_NARRATIVE_SUBCOMMANDS.includes(
      request.subcommand as NovelteaNarrativeSubcommand,
    )
  ) {
    throw new Error(
      `Unsupported noveltea_narrative subcommand "${String(request.subcommand)}". Allowed: ${NOVELTEA_NARRATIVE_SUBCOMMANDS.join(", ")}.`,
    );
  }

  const rawArgs = request.args ?? [];
  for (const arg of rawArgs) {
    if (typeof arg !== "string" || arg.includes("\0")) {
      throw new Error("noveltea_narrative args must be valid non-null strings.");
    }
    assertNotBlockedFlag(arg);
  }

  if (request.subcommand === "help") {
    let targetSubcommand: string | undefined;
    for (const arg of rawArgs) {
      if (arg === "--help" || arg === "-h" || arg === "--no-daemon" || arg === "--json") {
        continue;
      }
      if (!targetSubcommand && ALLOWED_NON_HELP_SUBCOMMANDS.has(arg)) {
        targetSubcommand = arg;
        continue;
      }
      throw new Error(`Unexpected argument "${arg}" for noveltea_narrative help.`);
    }
    return targetSubcommand
      ? ["--no-daemon", "--json", "narrative", targetSubcommand, "--help"]
      : ["--no-daemon", "--json", "narrative", "--help"];
  }

  if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
    return ["--no-daemon", "--json", "narrative", request.subcommand, "--help"];
  }

  const routeIndex = request.subcommand === "metrics" && rawArgs.some((arg, i) => arg === "--detail=route-index" || (arg === "--detail" && rawArgs[i + 1] === "route-index"));
  const allowedBranch = (flag: string, value: string) => routeIndex && flag === "--id" && isBranchSelectorId(value);
  const sanitized: string[] = [];
  let strippedLeadingStory = false;
  let seenNonHostArg = false;
  let expectingValueForFlag: string | null = null;

  for (let i = 0; i < rawArgs.length; i += 1) {
    const token = rawArgs[i]!;

    if (expectingValueForFlag !== null) {
      if (token.startsWith("-")) {
        throw new Error(`Flag "${expectingValueForFlag}" requires a value.`);
      }
      if (expectingValueForFlag === "--base") {
        assertSafeGitRef(token, "--base ref");
      } else if (isPathLikeToken(token) && !allowedBranch(expectingValueForFlag, token)) {
        throw new Error(
          `Path-like value "${token}" is not permitted for "${expectingValueForFlag}".`,
        );
      }
      sanitized.push(token);
      expectingValueForFlag = null;
      continue;
    }

    // Silently drop duplicate host-injected global flags copied from skill snippets
    if (token === "--no-daemon" || token === "--json") {
      continue;
    }

    // Silently strip a single harmless leading "story" / "./story" / "/story" copied from skill examples
    if (!seenNonHostArg && !strippedLeadingStory && HARMLESS_STORY_PREFIXES.has(token)) {
      strippedLeadingStory = true;
      seenNonHostArg = true;
      continue;
    }
    seenNonHostArg = true;

    if (!token.startsWith("-")) {
      throw new Error(
        `Positional argument "${token}" is not permitted: <catalog-root> is pinned by the host.`,
      );
    }
    if (!VALID_FLAG_TOKEN_PATTERN.test(token)) {
      throw new Error(`Invalid CLI flag token "${token}".`);
    }

    if (token.startsWith("--base=")) {
      const refValue = token.slice("--base=".length);
      assertSafeGitRef(refValue, "--base ref");
      sanitized.push("--base", refValue);
      continue;
    }

    if (token.includes("=")) {
      const eqIndex = token.indexOf("=");
      const flagName = token.slice(0, eqIndex);
      const flagVal = token.slice(eqIndex + 1);
      assertNotBlockedFlag(flagName);
      if (isPathLikeToken(flagVal) && !allowedBranch(flagName, flagVal)) {
        throw new Error(`Path-like value "${flagVal}" is not permitted for "${flagName}".`);
      }
      sanitized.push(token);
      continue;
    }

    sanitized.push(token);
    if (!BOOLEAN_FLAGS.has(token)) {
      expectingValueForFlag = token;
    }
  }

  if (expectingValueForFlag !== null) {
    throw new Error(`Flag "${expectingValueForFlag}" requires a value.`);
  }

  return [
    "--no-daemon",
    "--json",
    "narrative",
    request.subcommand,
    pinnedStoryRoot,
    ...sanitized,
  ];
}

/** Trusted host invocation; never bind this function directly to a model tool. */
export async function runNovelteaNarrative(
  request: NovelteaNarrativeRequest,
  options: NovelteaNarrativeOptions,
): Promise<NovelteaNarrativeResult> {
  return executeNarrative(request, options, false);
}

export async function runAgentNovelteaNarrative(
  request: NovelteaNarrativeRequest,
  options: NovelteaNarrativeOptions,
): Promise<NovelteaNarrativeResult> {
  return executeNarrative(validateAgentNarrativeRequest(request), options, true);
}

async function executeNarrative(
  request: NovelteaNarrativeRequest,
  options: NovelteaNarrativeOptions,
  agent: boolean,
): Promise<NovelteaNarrativeResult> {
  const pinnedStoryRoot = await realpath(resolve(options.storyRoot));
  const commandArgs = buildCommandArgs(request, pinnedStoryRoot);
  const binary = options.binary ?? "noveltea";
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_NARRATIVE_MAX_OUTPUT_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  if (agent && request.subcommand === "help") {
    const target = request.args?.[0] as keyof typeof AGENT_FLAGS | undefined;
    const entries = target ? [[target, NARRATIVE_FLAG_GUIDE[target]]] : Object.entries(NARRATIVE_FLAG_GUIDE);
    const help = [
      "NovelTea Studio narrative queries (Story root and JSON supplied by host).",
      ...entries.map(([name, flags]) => `narrative ${name}: ${flags}`),
      "Detail queries accept one kind and at most one exact ID; they cannot be combined with position queries. Detail selects evidence, not authorization or whole-Story passes. Consult diagnostics, selection.status and native completeness fields. Help: subcommand help or -h.",
    ].join("\n");
    return agentOutput(request, { exitCode: 0, stdout: JSON.stringify({ success: true, exitCode: 0, diagnostics: [], help, protocolVersion: 1 }), stderr: "", commandArgs: [] }, maxOutputBytes);
  }

  let stdout = "";
  let stderr = "";
  let exitCode = 0;

  try {
    const res = await execFile(binary, commandArgs, {
      cwd: options.cwd ?? pinnedStoryRoot,
      env: repositorySubprocessEnv(),
      maxBuffer: EXEC_MAX_BUFFER_BYTES,
      timeout: timeoutMs,
      signal: options.signal,
      encoding: "utf8",
    });
    stdout = res.stdout;
    stderr = res.stderr;
    exitCode = 0;
  } catch (err: unknown) {
    const execErr = err as {
      code?: number | string;
      stdout?: string;
      stderr?: string;
      killed?: boolean;
      signal?: string;
    };
    if (typeof execErr.code === "number") {
      exitCode = execErr.code;
      stdout = execErr.stdout ?? "";
      stderr = execErr.stderr ?? "";
    } else if (agent && execErr.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      return agentOutput(request, { exitCode: 1, stdout: execErr.stdout ?? "", stderr: execErr.stderr ?? "", commandArgs }, maxOutputBytes, true);
    } else {
      throw err;
    }
  }

  if (agent) return agentOutput(request, { exitCode, stdout, stderr, commandArgs }, maxOutputBytes);

  const combinedRaw = stdout && stderr ? `${stdout}\n[stderr]\n${stderr}` : stdout || stderr;
  const combinedRawBytes = Buffer.byteLength(combinedRaw, "utf8");
  const makeNotice = (rawSize: number) =>
    `\n... [output truncated at ${maxOutputBytes} bytes (raw size ${rawSize} bytes); ` +
    `${truncationHint(request)}]`;

  if (combinedRawBytes <= maxOutputBytes) {
    return {
      exitCode,
      stdout,
      stderr,
      output: combinedRaw,
      truncated: false,
      commandArgs,
    };
  }

  const cappedOutput = truncateUtf8Bytes(
    combinedRaw,
    maxOutputBytes,
    makeNotice(combinedRawBytes),
  );

  let cappedStdout = stdout;
  let cappedStderr = stderr;
  if (!stderr) {
    cappedStdout = cappedOutput.value;
  } else if (!stdout) {
    cappedStderr = cappedOutput.value;
  } else {
    const stdoutBytes = Buffer.byteLength(stdout, "utf8");
    const stderrBytes = Buffer.byteLength(stderr, "utf8");
    const stderrShare = Math.min(stderrBytes, Math.floor(maxOutputBytes / 2));
    const stdoutBudget = Math.max(0, maxOutputBytes - stderrShare);
    const actualStdoutBytes = Math.min(stdoutBytes, stdoutBudget);
    const stderrBudget = Math.max(0, maxOutputBytes - actualStdoutBytes);
    cappedStdout = truncateUtf8Bytes(stdout, stdoutBudget, makeNotice(stdoutBytes)).value;
    cappedStderr = truncateUtf8Bytes(stderr, stderrBudget, makeNotice(stderrBytes)).value;
  }

  return {
    exitCode,
    stdout: cappedStdout,
    stderr: cappedStderr,
    output: cappedOutput.value,
    truncated: true,
    commandArgs,
  };
}


/** Never expose a cut JSON document to a model. On overflow preserve native safety
 * evidence intact if it fits, otherwise fail closed and explicitly mark it unavailable. */
function agentOutput(
  request: NovelteaNarrativeRequest,
  result: Omit<NovelteaNarrativeResult, "output" | "truncated">,
  maxBytes: number,
  subprocessLimit = false,
): NovelteaNarrativeResult {
  const { stdout, stderr, exitCode } = result;
  const bytes = (text: string) => Buffer.byteLength(text, "utf8");
  const rawBytes = bytes(stdout) + bytes(stderr);
  let native: Record<string, unknown> | undefined;
  if (!subprocessLimit) {
    try {
      const parsed = JSON.parse(stdout);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) native = parsed;
    } catch { /* A failed subprocess may not produce JSON. */ }
  }
  if (native && !stderr && rawBytes <= maxBytes) return { ...result, output: stdout, truncated: false };
  if (native && stderr && rawBytes <= maxBytes) {
    const output = JSON.stringify({ ...native, studioStderr: stderr });
    if (bytes(output) <= maxBytes) return { ...result, stdout: output, stderr: "", output, truncated: false };
  }

  const studioOutput = {
    complete: false, rawBytes, maxBytes,
    reason: subprocessLimit ? "subprocess-buffer-limit" : rawBytes > maxBytes || native ? "output-budget" : "invalid-native-output",
    message: subprocessLimit || rawBytes > maxBytes || native
      ? "output truncated; no omitted evidence implies a pass."
      : "Native report unavailable; do not infer a pass.",
    recovery: agentRecoveryHint(request),
  };
  // Distinguish the underlying native status from this incomplete Studio response.
  const envelope = { success: false, exitCode: exitCode || 1, nativeExitCode: subprocessLimit ? null : exitCode };
  const detail = native?.detail as Record<string, unknown> | undefined;
  const summary = native?.summary as Record<string, unknown> | undefined;
  const metrics = native?.metrics as Record<string, unknown> | undefined;
  // Never sample diagnostics or Protected canon findings. Do not claim a native
  // selection was displayed: keep its original metadata separate from omitted rows.
  const evidence = {
    protocolVersion: native?.protocolVersion,
    diagnostics: native?.diagnostics,
    protection: detail?.protection ?? summary?.protection ?? native?.protection,
    authorization: detail?.authorization ?? summary?.authorization ?? native?.authorization,
    nativeSelection: detail?.selection,
    contractRevision: detail?.contractRevision ?? summary?.contractRevision ?? metrics?.contractRevision,
    catalogSourceRevision: detail?.catalogSourceRevision ?? metrics?.catalogSourceRevision,
    routeCoverage: detail?.routeCoverage ?? metrics?.routeCoverage,
    search: detail?.search,
    unverified: detail?.unverified ?? detail?.progressionUnverified,
  };
  const stringify = (fields: object, authorityEvidenceOmitted: boolean) =>
    JSON.stringify({ ...envelope, ...fields, studioOutput: { ...studioOutput, authorityEvidenceOmitted } });
  let output = stringify(evidence, !native);
  if (bytes(output) > maxBytes) {
    // Prioritize complete diagnostics and authority evidence over other metadata.
    const { diagnostics, protection, authorization } = evidence;
    output = stringify({ diagnostics, protection, authorization }, !native);
  }
  if (bytes(output) > maxBytes) {
    output = stringify({}, true);
  }
  if (bytes(output) > maxBytes) {
    output = JSON.stringify({ ...envelope, studioOutput: { complete: false, message: "output truncated; authority evidence omitted; narrow query", authorityEvidenceOmitted: true } });
  }
  if (bytes(output) > maxBytes) {
    // A tiny custom host budget cannot fit even the error envelope. Never send partial JSON.
    throw new Error("Narrative output budget too small to report incomplete evidence safely.");
  }
  return { ...result, exitCode: envelope.exitCode, stdout: output, stderr: "", output, truncated: true };
}
