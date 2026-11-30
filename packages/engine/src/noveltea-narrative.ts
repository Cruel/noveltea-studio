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

/** The native CLI owns validation; these contracts document its supported Story-scoped arguments. */
export const NARRATIVE_FLAG_GUIDE = {
  validate: "[--base <verified-commit>] [--summary [--position <narrative-position-id>]...] [--readiness [--stage <foundation|architecture|interactive|composition|review>] [--view <design|approved>] [--milestone <milestone-id>]...]",
  readiness: "[--stage <foundation|architecture|interactive|composition|review>] [--view <design|approved>] [--milestone <milestone-id>]... [--summary]",
  context: "--kind <dialogue|event|character|puzzle|milestone|review> [--id <typed-id>]... [--position <narrative-position-id>] [--scope <focused|related>]; without --id or --position only --kind review is valid",
  metrics: "[--summary] (omit route enumeration, source revisions and detailed budget findings)",
  help: "[validate|readiness|context|metrics]",
} as const satisfies Record<NovelteaNarrativeSubcommand, string>;

function truncationHint(request: NovelteaNarrativeRequest): string {
  const args = request.args ?? [];
  if (request.subcommand === "help" || args.includes("--help") || args.includes("-h")) {
    return "request help for an individual subcommand if available";
  }
  switch (request.subcommand) {
    case "validate":
    case "readiness":
    case "metrics":
      return args.includes("--summary")
        ? "compact output still exceeds the limit; inspect relevant Story records directly"
        : "re-run with --summary to keep output compact";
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
  "--summary",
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
      } else if (isPathLikeToken(token)) {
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
      if (isPathLikeToken(flagVal)) {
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

export async function runNovelteaNarrative(
  request: NovelteaNarrativeRequest,
  options: NovelteaNarrativeOptions,
): Promise<NovelteaNarrativeResult> {
  const pinnedStoryRoot = await realpath(resolve(options.storyRoot));
  const commandArgs = buildCommandArgs(request, pinnedStoryRoot);
  const binary = options.binary ?? "noveltea";
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_NARRATIVE_MAX_OUTPUT_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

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
    } else {
      throw err;
    }
  }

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
