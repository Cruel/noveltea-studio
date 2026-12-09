import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import {
  InMemoryCredentialStore,
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Context,
  type Model,
  type ModelsSimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  ACTIVE_NOVELTEA_SKILLS,
  buildRoleMethodology,
  createLocalWorkspaceBackend,
  createPiRuntimeProvider,
  createPiWorkspaceTools,
  ROLE_CORE_SKILLS,
  resolveInstalledSkills,
  StoryEngine,
  VIRTUAL_STORY_CWD,
  type PiRole,
} from "../src/index.js";
import { createAskAuthorTool } from "../src/author-prompt.js";
import { createSubmitReviewTool } from "../src/editorial-review.js";
import { applyCodexSharedCachePolicy } from "../src/pi-codex-cache.js";

function stubForbiddenWebSocket(t: TestContext) {
  let attempts = 0;
  const original = globalThis.WebSocket;
  (globalThis as { WebSocket?: unknown }).WebSocket = class ForbiddenWebSocket {
    constructor() {
      attempts++;
      throw new Error("WebSocket unavailable in test.");
    }
  };
  t.after(() => {
    (globalThis as { WebSocket?: unknown }).WebSocket = original;
  });
  return { getAttempts: () => attempts };
}

function fakeCodexJwt(accountId: string, tokenTag: string): string {
  const payload = Buffer.from(
    JSON.stringify({
      "https://api.openai.com/auth": { chatgpt_account_id: accountId },
      tag: tokenTag,
    }),
  ).toString("base64url");
  return `hdr.${payload}.sig`;
}

function decodeFetchBody(init?: RequestInit): Record<string, unknown> {
  const headers = new Headers(init?.headers);
  const body = init?.body;
  if (headers.get("content-encoding") === "zstd") {
    const bytes = body instanceof Uint8Array ? body : new Uint8Array(body as ArrayBuffer);
    return JSON.parse(zstdDecompressSync(bytes).toString("utf8")) as Record<string, unknown>;
  }
  return JSON.parse(String(body)) as Record<string, unknown>;
}

function codexSseResponse(text: string, opts: { cachedTokens?: number; inputTokens?: number; responseId?: string } = {}): Response {
  const inputTokens = opts.inputTokens ?? 2400;
  const cachedTokens = opts.cachedTokens ?? 0;
  const responseId = opts.responseId ?? "resp_test_1";
  const events = [
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
    },
    {
      type: "response.content_part.added",
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "" },
    },
    {
      type: "response.output_text.delta",
      output_index: 0,
      content_index: 0,
      delta: text,
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: {
        type: "message",
        id: "msg_1",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text }],
      },
    },
    {
      type: "response.completed",
      response: {
        id: responseId,
        status: "completed",
        output: [
          {
            type: "message",
            id: "msg_1",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text }],
          },
        ],
        usage: {
          input_tokens: inputTokens,
          input_tokens_details: { cached_tokens: cachedTokens },
          output_tokens: 12,
          total_tokens: inputTokens + 12,
        },
      },
    },
  ];
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function createSkillsFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pi-prefix-skills-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const skillsDir = join(root, "skills");
  const storyRoot = join(root, "story");
  const sessionsDir = join(root, "sessions");
  await mkdir(storyRoot, { recursive: true });
  await mkdir(sessionsDir, { recursive: true });
  for (const name of ACTIVE_NOVELTEA_SKILLS) {
    if (name === "nt-narrative-review") {
      await mkdir(join(skillsDir, name, "references"), { recursive: true });
      for (const procedure of ["continuity.md", "player-experience.md", "narrative-craft.md"]) {
        await writeFile(join(skillsDir, name, "references", procedure), "# " + procedure + " procedure");
      }
    }
    await mkdir(join(skillsDir, name, "references"), { recursive: true });
    await writeFile(
      join(skillsDir, name, "SKILL.md"),
      `---\nname: ${name}\ndescription: Guide for ${name}.\n---\n# ${name}\nGuidance body for ${name}.\n`,
    );
    await writeFile(join(skillsDir, name, "references/guide.md"), `# ${name} reference\n`);
    await writeFile(join(skillsDir, name, "references/sources.md"), "Provenance");
    await writeFile(join(skillsDir, name, "references/compatibility.md"), "Compatibility");
  }
  const inventory = await resolveInstalledSkills({ skillsDir });
  return { root, skillsDir, storyRoot, sessionsDir, inventory };
}

async function createCodexRuntime(token: string) {
  const credentials = new InMemoryCredentialStore();
  await credentials.modify("openai-codex", async () => ({
    type: "oauth",
    access: token,
    refresh: "refresh-secret-token",
    expires: Date.now() + 3_600_000,
    clientId: "test-client",
  }));
  return {
    credentials,
    runtime: await ModelRuntime.create({ credentials, modelsPath: null, refreshOnCreate: false }),
  };
}

test("buildRoleMethodology constructs immutable role-core prefixes with non-duplicated specialist suffixes", async (t) => {
  const { skillsDir, inventory } = await createSkillsFixture(t);

  assert.equal(VIRTUAL_STORY_CWD, "/story");
  assert.deepEqual(ROLE_CORE_SKILLS.planner, ["nt-catalog", "nt-story-orchestrate"]);
  assert.deepEqual(ROLE_CORE_SKILLS.author, ["nt-catalog"]);
  assert.deepEqual(ROLE_CORE_SKILLS.reviewer, ["nt-catalog", "nt-narrative-review"]);

  const authorComp = await buildRoleMethodology("author", [
    inventory.get("nt-narrative-composition"),
    inventory.get("nt-catalog"),
    inventory.get("nt-catalog"),
  ]);
  const authorChar = await buildRoleMethodology("author", [
    inventory.get("nt-catalog"),
    inventory.get("nt-character-development"),
  ]);

  assert.deepEqual(authorComp.coreSkills, ["nt-catalog"]);
  assert.deepEqual(authorComp.specialistSkills, ["nt-narrative-composition"]);
  assert.equal(authorComp.primedPrefix, authorChar.primedPrefix);
  assert.equal(authorComp.primedFingerprint, authorChar.primedFingerprint);
  assert.notEqual(authorComp.fullFingerprint, authorChar.fullFingerprint);
  assert.match(authorComp.primedPrefix, /# nt-catalog/);
  assert.doesNotMatch(authorComp.primedPrefix, /# nt-narrative-composition/);
  assert.match(authorComp.specialistSuffix, /# nt-narrative-composition/);
  assert.doesNotMatch(authorComp.specialistSuffix, /# nt-catalog/);
  assert.equal(authorComp.fullPrompt.split("--- BEGIN nt-catalog ---").length - 1, 1);
  assert.equal(authorComp.fullPrompt.split("--- BEGIN nt-narrative-composition ---").length - 1, 1);
  assert.ok(authorComp.primedPrefix.includes("skill://nt-catalog/references/guide.md"));
  assert.ok(authorComp.specialistSuffix.includes("skill://nt-narrative-composition/references/guide.md"));
  assert.doesNotMatch(authorComp.fullPrompt, /sources\.md|compatibility\.md/);

  const plannerExisting = await buildRoleMethodology("planner", [
    inventory.get("nt-story-orchestrate"),
    inventory.get("nt-catalog"),
  ]);
  const plannerDiscovery = await buildRoleMethodology("planner", [
    inventory.get("nt-story-discovery"),
    inventory.get("nt-catalog"),
    inventory.get("nt-story-orchestrate"),
  ]);
  assert.deepEqual(plannerExisting.coreSkills, ["nt-catalog", "nt-story-orchestrate"]);
  assert.deepEqual(plannerExisting.specialistSkills, []);
  assert.equal(plannerExisting.specialistSuffix, "");
  assert.deepEqual(plannerDiscovery.coreSkills, ["nt-catalog", "nt-story-orchestrate"]);
  assert.deepEqual(plannerDiscovery.specialistSkills, ["nt-story-discovery"]);
  assert.equal(plannerExisting.primedPrefix, plannerDiscovery.primedPrefix);
  assert.equal(plannerExisting.primedFingerprint, plannerDiscovery.primedFingerprint);
  assert.notEqual(plannerExisting.fullFingerprint, plannerDiscovery.fullFingerprint);

  const reviewer = await buildRoleMethodology("reviewer", [
    inventory.get("nt-narrative-review"),
    inventory.get("nt-catalog"),
  ]);
  assert.deepEqual(reviewer.coreSkills, ["nt-catalog", "nt-narrative-review"]);
  assert.deepEqual(reviewer.specialistSkills, []);
  assert.equal(reviewer.specialistSuffix, "");
  assert.equal(reviewer.fullPrompt, reviewer.primedPrefix);

  await writeFile(join(skillsDir, "nt-catalog/SKILL.md"), "# nt-catalog\nUpdated core guidance.\n");
  const updatedAuthor = await buildRoleMethodology("author", [
    inventory.get("nt-catalog"),
    inventory.get("nt-narrative-composition"),
  ]);
  assert.notEqual(updatedAuthor.primedFingerprint, authorComp.primedFingerprint);
  assert.notEqual(updatedAuthor.fullFingerprint, authorComp.fullFingerprint);
});

test("Codex SDK wire payloads reuse shared cache keys across independent sessions, separate incompatible keys, strip Pi boilerplate, and never leak credentials or Story content", async (t) => {
  const f = await createSkillsFixture(t);
  const workspace = await createLocalWorkspaceBackend({ storyRoot: f.storyRoot, installedSkills: f.inventory });

  const captured: Array<{
    readonly url: string;
    readonly headers: Headers;
    readonly body: Record<string, unknown>;
  }> = [];

  // Fail loudly if WebSocket transport is ever attempted under the shared Codex SSE policy.
  const wsStub = stubForbiddenWebSocket(t);

  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    captured.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: decodeFetchBody(init),
    });
    return codexSseResponse("Acknowledged.", { cachedTokens: captured.length > 1 ? 2048 : 0 });
  });

  const tokenA1 = fakeCodexJwt("acct-alpha", "secret-token-alpha-1");
  const tokenA2 = fakeCodexJwt("acct-alpha", "secret-token-alpha-2-rotated");
  const tokenB = fakeCodexJwt("acct-beta", "secret-token-beta");
  const { runtime: runtimeA1 } = await createCodexRuntime(tokenA1);
  const { runtime: runtimeA2 } = await createCodexRuntime(tokenA2);
  const { runtime: runtimeB } = await createCodexRuntime(tokenB);

  let currentAlphaRuntime = runtimeA1;
  const provider = createPiRuntimeProvider({
    sessionsDir: f.sessionsDir,
    suppressAmbientHostCredentials: true,
    modelRuntime: (ownerId) => {
      if (ownerId === "owner-alpha-secret-id") return currentAlphaRuntime;
      if (ownerId === "owner-beta") return runtimeB;
      throw new Error(`Unexpected owner ${ownerId}`);
    },
  });

  const reviewerToolsRound1 = [
    ...createPiWorkspaceTools(workspace, { profile: "read-only", gitDiffRange: { baseSha: "aaa111", targetSha: "bbb222" } }),
    createSubmitReviewTool(() => {}),
  ];
  const reviewerToolsRound1DifferentShas = [
    ...createPiWorkspaceTools(workspace, { profile: "read-only", gitDiffRange: { baseSha: "ccc333", targetSha: "ddd444" } }),
    createSubmitReviewTool(() => {}),
  ];
  const reviewerToolsRound2Incremental = [
    ...createPiWorkspaceTools(workspace, {
      profile: "read-only",
      gitDiffRange: { baseSha: "aaa111", targetSha: "eee555", incrementalBaseSha: "bbb222" },
    }),
    createSubmitReviewTool(() => {}),
  ];
  const authorTools = [
    ...createPiWorkspaceTools(workspace, { profile: "writer" }),
    createAskAuthorTool(() => {}),
  ];
  const reviewerSkills = [f.inventory.get("nt-catalog"), f.inventory.get("nt-narrative-review")];

  const run = async (opts: {
    ownerId?: string;
    threadId: string;
    sessionId: string;
    role: PiRole;
    model?: string;
    thinking?: "low" | "medium" | "high";
    skills?: typeof reviewerSkills;
    tools: typeof reviewerToolsRound1;
    prompt: string;
  }) => {
    const before = captured.length;
    await provider.run({
      ownerId: opts.ownerId ?? "owner-alpha-secret-id",
      threadId: opts.threadId,
      sessionId: opts.sessionId,
      role: opts.role,
      roleConfig: { model: opts.model ?? "openai-codex/gpt-6-luna", thinking: opts.thinking ?? "medium" },
      skills: opts.skills ?? reviewerSkills,
      tools: opts.tools,
      extensions: [],
      prompt: opts.prompt,
      signal: new AbortController().signal,
      remainingBudget: {},
    });
    assert.equal(captured.length, before + 1);
    return captured.at(-1)!;
  };

  // 1. Two independent Reviewer sessions on different Threads, revisions, and assignments -> IDENTICAL prefix & cache key.
  const rev1 = await run({
    threadId: "thread-alpha-one",
    sessionId: "reviewer-session-1",
    role: "reviewer",
    tools: reviewerToolsRound1,
    prompt: "Review SECRET_STORY_SENTINEL_ONE at revision aaa111..bbb222 on 2026-12-02.",
  });
  const rev2 = await run({
    threadId: "thread-alpha-two",
    sessionId: "reviewer-session-2",
    role: "reviewer",
    tools: reviewerToolsRound1DifferentShas,
    prompt: "Review SECRET_STORY_SENTINEL_TWO at revision ccc333..ddd444 on 2026-12-03.",
  });

  const key1 = String(rev1.body.prompt_cache_key ?? "");
  const key2 = String(rev2.body.prompt_cache_key ?? "");
  assert.match(key1, /^nt-p1-[0-9a-f]{48}$/);
  assert.ok(key1.length <= 64);
  assert.equal(key1, key2);
  assert.equal(rev1.headers.get("accept"), "text/event-stream");
  assert.equal(rev1.headers.get("session-id"), key1);
  assert.equal(rev2.headers.get("session-id"), key2);

  // Inspect actual serialized wire input array: [additional_tools, developer, user].
  const input1 = rev1.body.input as Array<{ type?: string; role?: string; content?: unknown; tools?: unknown }>;
  const input2 = rev2.body.input as Array<{ type?: string; role?: string; content?: unknown; tools?: unknown }>;
  assert.equal(input1[0]?.type, "additional_tools");
  assert.equal(input1[1]?.role, "developer");
  assert.equal(input1[2]?.role, "user");
  assert.deepEqual(input1[0], input2[0], "Serialized tool definitions must match byte-for-byte");
  assert.equal(input1[1]?.content, input2[1]?.content, "Serialized developer system prompt must match byte-for-byte");

  const devPrompt = String(input1[1]?.content ?? "");
  assert.doesNotMatch(devPrompt, /coding assistant running inside pi/i);
  assert.doesNotMatch(devPrompt, /README\.md|docs\/extensions\.md|pi-sessions/);
  assert.doesNotMatch(devPrompt, /thread-alpha-one|aaa111|bbb222|SECRET_STORY_SENTINEL_ONE|owner-alpha-secret-id/);
  assert.match(devPrompt, /<cwd>\n\/story\n<\/cwd>/);
  assert.match(JSON.stringify(input1[2]?.content), /SECRET_STORY_SENTINEL_ONE/);

  // No credentials, ownerId plaintext, or Story content in key or non-auth headers.
  assert.ok(!key1.includes("owner-alpha") && !key1.includes("acct-alpha") && !key1.includes("secret-token"));
  assert.ok(!key1.includes("SECRET_STORY"));
  for (const [headerName, headerValue] of rev1.headers.entries()) {
    if (headerName.toLowerCase() === "authorization" || headerName.toLowerCase() === "chatgpt-account-id") continue;
    assert.doesNotMatch(headerValue, /owner-alpha|secret-token|SECRET_STORY|refresh-secret/i, `Header ${headerName} leaked sensitive material`);
  }

  // Distinct local Pi session UUIDs & independent JSONL transcripts.
  const jsonlPaths = (await readdir(f.sessionsDir, { recursive: true })).filter((p) => p.endsWith(".jsonl"));
  assert.equal(jsonlPaths.length, 2);
  const headers = await Promise.all(
    jsonlPaths.map(async (p) => JSON.parse((await readFile(join(f.sessionsDir, p), "utf8")).split("\n")[0]!)),
  );
  assert.notEqual(headers[0].id, headers[1].id);
  assert.notEqual(headers[0].id, key1);

  // 2. Credential rotation for the SAME owner preserves the cache key (raw credentials never enter key material).
  currentAlphaRuntime = runtimeA2;
  const revRotated = await run({
    threadId: "thread-alpha-three",
    sessionId: "reviewer-session-3",
    role: "reviewer",
    tools: reviewerToolsRound1,
    prompt: "Review after token rotation.",
  });
  assert.equal(revRotated.body.prompt_cache_key, key1);

  // 3. Tool-schema variants separate keys (Round-2 incremental git_diff with `scope`, and writer tools).
  const revRound2 = await run({
    threadId: "thread-alpha-four",
    sessionId: "reviewer-session-4",
    role: "reviewer",
    tools: reviewerToolsRound2Incremental,
    prompt: "Re-review incremental diff.",
  });
  assert.notEqual(revRound2.body.prompt_cache_key, key1);

  const author1 = await run({
    threadId: "thread-alpha-five",
    sessionId: "author-session-1",
    role: "author",
    skills: [f.inventory.get("nt-catalog"), f.inventory.get("nt-character-development")],
    tools: authorTools,
    prompt: "Author characters.",
  });
  const author2 = await run({
    threadId: "thread-alpha-six",
    sessionId: "author-session-2",
    role: "author",
    skills: [f.inventory.get("nt-catalog"), f.inventory.get("nt-narrative-composition")],
    tools: authorTools,
    prompt: "Compose prose.",
  });
  assert.notEqual(author1.body.prompt_cache_key, key1);
  assert.equal(
    author1.body.prompt_cache_key,
    author2.body.prompt_cache_key,
    "Author sessions with different specialist skills share their stable role-core cache key",
  );
  const authorDev1 = String((author1.body.input as Array<{ content?: string }>)[1]?.content ?? "");
  const authorDev2 = String((author2.body.input as Array<{ content?: string }>)[1]?.content ?? "");
  const expectedPrefix = (await buildRoleMethodology("author", [f.inventory.get("nt-catalog")])).primedPrefix;
  assert.ok(authorDev1.startsWith(expectedPrefix));
  assert.ok(authorDev2.startsWith(expectedPrefix));

  // 4. Physical model, thinking level, owner, and methodology edits separate keys.
  const revSol = await run({
    threadId: "thread-sol",
    sessionId: "reviewer-sol",
    role: "reviewer",
    model: "openai-codex/gpt-6.2-sol",
    tools: reviewerToolsRound1,
    prompt: "Review on Sol.",
  });
  assert.notEqual(revSol.body.prompt_cache_key, key1);

  const revHigh = await run({
    threadId: "thread-high",
    sessionId: "reviewer-high",
    role: "reviewer",
    thinking: "high",
    tools: reviewerToolsRound1,
    prompt: "Review on Luna high.",
  });
  assert.notEqual(revHigh.body.prompt_cache_key, key1);

  const revBeta = await run({
    ownerId: "owner-beta",
    threadId: "thread-alpha-one",
    sessionId: "reviewer-beta",
    role: "reviewer",
    tools: reviewerToolsRound1,
    prompt: "Review for owner beta.",
  });
  assert.notEqual(revBeta.body.prompt_cache_key, key1, "Different owners must never share a cache key");

  await writeFile(join(f.skillsDir, "nt-narrative-review/SKILL.md"), "# nt-narrative-review\nRevised review rubric.\n");
  const updatedInventory = await resolveInstalledSkills({ skillsDir: f.skillsDir });
  const revEdited = await run({
    threadId: "thread-edited",
    sessionId: "reviewer-edited",
    role: "reviewer",
    skills: [updatedInventory.get("nt-catalog"), updatedInventory.get("nt-narrative-review")],
    tools: reviewerToolsRound1,
    prompt: "Review after methodology edit.",
  });
  assert.notEqual(revEdited.body.prompt_cache_key, key1);

  // 4b. Control-tool schema variants (e.g. submit_review vs submit_narrative_rubric) and credential scope
  // (ambient vs isolated, or distinct baseUrl) must separate keys.
  const rubricTools = [
    ...createPiWorkspaceTools(workspace, { profile: "read-only" }),
    {
      name: "submit_narrative_rubric",
      label: "Submit Rubric",
      description: "Record narrative rubric scores.",
      parameters: { type: "object", properties: {}, required: [], additionalProperties: false } as unknown as (typeof reviewerToolsRound1)[number]["parameters"],
      async execute() {
        return { content: [{ type: "text" as const, text: "Recorded." }], details: undefined };
      },
    },
  ];
  const revRubric = await run({
    threadId: "thread-rubric",
    sessionId: "reviewer-rubric",
    role: "reviewer",
    skills: reviewerSkills,
    tools: rubricTools,
    prompt: "Assess rubric.",
  });
  assert.notEqual(revRubric.body.prompt_cache_key, key1);

  const ambientProvider = createPiRuntimeProvider({
    sessionsDir: join(f.root, "ambient-sessions"),
    modelRuntime: runtimeA1,
  });
  const ambientBefore = captured.length;
  await ambientProvider.run({
    ownerId: "owner-alpha-secret-id",
    threadId: "thread-alpha-one",
    sessionId: "reviewer-ambient",
    role: "reviewer",
    roleConfig: { model: "openai-codex/gpt-6-luna", thinking: "medium" },
    skills: reviewerSkills,
    tools: reviewerToolsRound1,
    extensions: [],
    prompt: "Ambient scope review.",
    signal: new AbortController().signal,
    remainingBudget: {},
  });
  assert.notEqual(
    captured[ambientBefore]!.body.prompt_cache_key,
    key1,
    "Ambient and isolated credential scopes must never share a cache key",
  );

  // Distinct non-isolated agentDir credential scopes and distinct baseUrl endpoints separate keys.
  const ambientDir1 = join(f.root, "agent-dir-one");
  const ambientDir2 = join(f.root, "agent-dir-two");
  await mkdir(ambientDir1, { recursive: true });
  await mkdir(ambientDir2, { recursive: true });
  const ambientKey1 = captured[ambientBefore]!.body.prompt_cache_key;
  const ambientOtherDirProvider = createPiRuntimeProvider({
    sessionsDir: join(f.root, "ambient-sessions-2"),
    agentDir: ambientDir2,
    modelRuntime: runtimeA1,
  });
  const ambientDir2Before = captured.length;
  await ambientOtherDirProvider.run({
    ownerId: "owner-alpha-secret-id",
    threadId: "thread-alpha-one",
    sessionId: "reviewer-ambient-2",
    role: "reviewer",
    roleConfig: { model: "openai-codex/gpt-6-luna", thinking: "medium" },
    skills: reviewerSkills,
    tools: reviewerToolsRound1,
    extensions: [],
    prompt: "Ambient scope review in second agentDir.",
    signal: new AbortController().signal,
    remainingBudget: {},
  });
  assert.notEqual(
    captured[ambientDir2Before]!.body.prompt_cache_key,
    ambientKey1,
    "Distinct non-isolated agentDir scopes must not collide",
  );

  // Distinct baseUrl endpoint separates keys even for the same owner/model/tools/methodology.
  const baseUrlA = applyCodexSharedCachePolicy(
    {
      enabled: true,
      retryEnabled: true,
      ownerId: "owner-alpha-secret-id",
      credentialScopeTag: "isolated-vault",
      localSessionId: "local-1",
      primedMethodologyFingerprint: "fp-1",
      fallbackTools: reviewerToolsRound1,
    },
    runtimeA1.getModel("openai-codex", "gpt-6-luna")!,
    { messages: [] },
    { sessionId: "local-1", reasoning: "medium" },
    "isolated",
    "OAuth",
    "https://proxy-a.example/backend-api",
  );
  const baseUrlB = applyCodexSharedCachePolicy(
    {
      enabled: true,
      retryEnabled: true,
      ownerId: "owner-alpha-secret-id",
      credentialScopeTag: "isolated-vault",
      localSessionId: "local-1",
      primedMethodologyFingerprint: "fp-1",
      fallbackTools: reviewerToolsRound1,
    },
    runtimeA1.getModel("openai-codex", "gpt-6-luna")!,
    { messages: [] },
    { sessionId: "local-1", reasoning: "medium" },
    "isolated",
    "OAuth",
    "https://proxy-b.example/backend-api",
  );
  assert.notEqual(baseUrlA?.sessionId, baseUrlB?.sessionId, "Distinct baseUrl endpoints must separate cache keys");

  // Compaction / summary calls (`cacheRetention: "none"` or non-session routing ID) bypass shared cache policy.
  const compactionOpts = applyCodexSharedCachePolicy(
    {
      enabled: true,
      retryEnabled: true,
      ownerId: "owner-alpha-secret-id",
      credentialScopeTag: "isolated-vault",
      localSessionId: "local-1",
      primedMethodologyFingerprint: "fp-1",
      fallbackTools: reviewerToolsRound1,
    },
    runtimeA1.getModel("openai-codex", "gpt-6-luna")!,
    { messages: [] },
    { sessionId: "local-1", cacheRetention: "none", transport: "auto" },
    "isolated",
    "OAuth",
  );
  assert.equal(compactionOpts?.sessionId, "local-1");
  assert.equal(compactionOpts?.transport, "auto");

  // Zero WebSocket attempts across all shared-mode Codex runs above.
  assert.equal(wsStub.getAttempts(), 0, "Shared Codex SSE policy must never attempt a WebSocket connection");

  // 5. Unique-session-key baseline mode (`codexPromptCache: "session"`) retains default transport (with safe SSE fallback) and distinct local UUIDs.
  const baselineProvider = createPiRuntimeProvider({
    sessionsDir: join(f.root, "baseline-sessions"),
    codexPromptCache: "session",
    suppressAmbientHostCredentials: true,
    modelRuntime: () => runtimeA1,
  });
  const baseBefore = captured.length;
  for (const sessionId of ["base-1", "base-2"]) {
    await baselineProvider.run({
      ownerId: "owner-alpha-secret-id",
      threadId: "thread-base",
      sessionId,
      role: "reviewer",
      roleConfig: { model: "openai-codex/gpt-6-luna", thinking: "medium" },
      skills: reviewerSkills,
      tools: reviewerToolsRound1,
      extensions: [],
      prompt: `Baseline ${sessionId}`,
      signal: new AbortController().signal,
      remainingBudget: {},
    });
  }
  assert.equal(wsStub.getAttempts(), 2, "Session-baseline mode retains Pi default auto transport and falls back safely to SSE");
  const baseKey1 = String(captured[baseBefore]!.body.prompt_cache_key ?? "");
  const baseKey2 = String(captured[baseBefore + 1]!.body.prompt_cache_key ?? "");
  assert.notEqual(baseKey1, baseKey2);
  assert.doesNotMatch(baseKey1, /^nt-p1-/);
});

test("Codex shared SSE caching handles concurrent reviewers, retries, abort, cache misses, warm Round-2 continuity, and leaves non-Codex providers on Pi defaults", async (t) => {
  const f = await createSkillsFixture(t);
  const workspace = await createLocalWorkspaceBackend({ storyRoot: f.storyRoot, installedSkills: f.inventory });
  const { runtime: codexRuntime } = await createCodexRuntime(fakeCodexJwt("acct-conc", "tok-conc"));

  const wsStub = stubForbiddenWebSocket(t);
  t.after(() => {
    assert.equal(wsStub.getAttempts(), 0, "Shared Codex SSE policy must never attempt a WebSocket connection");
  });

  const seen: Array<{ key: string; promptText: string }> = [];
  let transientFailuresRemaining = 1;
  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = decodeFetchBody(init);
    const key = String(body.prompt_cache_key ?? "");
    const input = body.input as Array<{ role?: string; content?: unknown }>;
    const lastUser = [...input].reverse().find((item) => item.role === "user");
    const promptText = JSON.stringify(lastUser?.content ?? "");
    seen.push({ key, promptText });

    if (promptText.includes("TRIGGER_ABORT")) {
      await new Promise<void>((_, reject) => {
        const onAbort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        if (init?.signal?.aborted) onAbort();
        else init?.signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    if (promptText.includes("TRIGGER_RETRY") && transientFailuresRemaining > 0) {
      transientFailuresRemaining--;
      return new Response(JSON.stringify({ error: { message: "transient 503" } }), {
        status: 503,
        headers: { "retry-after-ms": "10" },
      });
    }
    // Simulate cache miss (cachedTokens: 0) even on warm key — must succeed normally.
    return codexSseResponse(`OK:${promptText.slice(0, 24)}`, { cachedTokens: 0 });
  });

  const provider = createPiRuntimeProvider({
    sessionsDir: f.sessionsDir,
    suppressAmbientHostCredentials: true,
    modelRuntime: () => codexRuntime,
    retryEnabled: true,
  });

  const reviewerSkills = [f.inventory.get("nt-catalog"), f.inventory.get("nt-narrative-review")];
  const makeRound1Tools = () => [
    ...createPiWorkspaceTools(workspace, { profile: "read-only", gitDiffRange: { baseSha: "111", targetSha: "222" } }),
    createSubmitReviewTool(() => {}),
  ];
  const makeRound2Tools = () => [
    ...createPiWorkspaceTools(workspace, {
      profile: "read-only",
      gitDiffRange: { baseSha: "111", targetSha: "333", incrementalBaseSha: "222" },
    }),
    createSubmitReviewTool(() => {}),
  ];

  // 1. Three concurrent independent reviewer sessions share one SSE cache key without WebSocket collision.
  await Promise.all(
    ["continuity", "fairness", "voice"].map((lens) =>
      provider.run({
        ownerId: "owner-conc",
        threadId: "thread-conc",
        sessionId: `reviewer-${lens}`,
        role: "reviewer",
        roleConfig: { model: "openai-codex/gpt-6-luna", thinking: "medium" },
        skills: reviewerSkills,
        tools: makeRound1Tools(),
        extensions: [],
        prompt: `Concurrent lens ${lens}`,
        signal: new AbortController().signal,
        remainingBudget: {},
      }),
    ),
  );
  assert.equal(seen.length, 3);
  assert.equal(new Set(seen.map((s) => s.key)).size, 1);

  // 2. Warm Round-2 re-review (same sessionId, incremental git_diff added mid-session and thinking level changed)
  // keeps Round-1 leading-tools and initial-effort cache key (`effortBaseline: "initial"`).
  const round1Key = seen[0]!.key;
  await provider.run({
    ownerId: "owner-conc",
    threadId: "thread-conc",
    sessionId: "reviewer-continuity",
    role: "reviewer",
    roleConfig: { model: "openai-codex/gpt-6-luna", thinking: "high" },
    skills: reviewerSkills,
    tools: makeRound2Tools(),
    extensions: [],
    prompt: "Round 2 incremental re-review.",
    signal: new AbortController().signal,
    remainingBudget: {},
  });
  assert.equal(seen.at(-1)!.key, round1Key, "Warm Round-2 session must retain Round-1 leading-tools and initial-effort cache key");

  // 3. Transient 503 retries cleanly over SSE with the same key.
  await provider.run({
    ownerId: "owner-conc",
    threadId: "thread-retry",
    sessionId: "reviewer-retry",
    role: "reviewer",
    roleConfig: { model: "openai-codex/gpt-6-luna", thinking: "medium" },
    skills: reviewerSkills,
    tools: makeRound1Tools(),
    extensions: [],
    prompt: "TRIGGER_RETRY review",
    signal: new AbortController().signal,
    remainingBudget: {},
  });
  assert.equal(transientFailuresRemaining, 0);
  const retryEntries = seen.filter((entry) => entry.promptText.includes("TRIGGER_RETRY"));
  assert.equal(retryEntries.length, 2);
  assert.equal(retryEntries[0]!.key, round1Key);
  assert.equal(retryEntries[1]!.key, round1Key);

  // 4. Abort mid-SSE stream settles cleanly without throwing.
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 30);
  const abortedResult = await provider.run({
    ownerId: "owner-conc",
    threadId: "thread-abort",
    sessionId: "reviewer-abort",
    role: "reviewer",
    roleConfig: { model: "openai-codex/gpt-6-luna", thinking: "medium" },
    skills: reviewerSkills,
    tools: makeRound1Tools(),
    extensions: [],
    prompt: "TRIGGER_ABORT review",
    signal: controller.signal,
    remainingBudget: {},
  });
  assert.equal(abortedResult.calls, 1);

  // 5. Non-Codex provider retains default Pi sessionId (unique per session) and default transport ("auto").
  const nonCodexModel: Model<Api> = {
    id: "claude-sonnet-4-5",
    name: "claude-sonnet-4-5",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com",
    reasoning: true,
    input: ["text"],
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    contextWindow: 200_000,
    maxTokens: 16_000,
  };
  const nonCodexCalls: Array<ModelsSimpleStreamOptions | undefined> = [];
  const fakeNonCodexRuntime = {
    getModel: () => nonCodexModel,
    getAvailable: async () => [nonCodexModel],
    hasConfiguredAuth: () => true,
    settleCredentialWrites: async () => {},
    streamSimple: (model: Model<Api>, _context: Context, options?: ModelsSimpleStreamOptions) => {
      nonCodexCalls.push(options);
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = {
        role: "assistant",
        content: [{ type: "text", text: "Done." }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: Date.now(),
      };
      queueMicrotask(() => {
        stream.push({ type: "done", reason: "stop", message });
        stream.end(message);
      });
      return stream;
    },
  } as unknown as ModelRuntime;

  const nonCodexProvider = createPiRuntimeProvider({
    modelRuntime: fakeNonCodexRuntime,
    sessionsDir: join(f.root, "non-codex-sessions"),
  });
  for (const sessionId of ["non-codex-1", "non-codex-2"]) {
    await nonCodexProvider.run({
      ownerId: "owner-1",
      threadId: "thread-1",
      sessionId,
      role: "reviewer",
      roleConfig: { model: "anthropic/claude-sonnet-4-5", thinking: "medium" },
      skills: reviewerSkills,
      tools: makeRound1Tools(),
      extensions: [],
      prompt: `Non-codex ${sessionId}`,
      signal: new AbortController().signal,
      remainingBudget: {},
    });
  }
  assert.equal(nonCodexCalls.length, 2);
  assert.notEqual(nonCodexCalls[0]?.sessionId, nonCodexCalls[1]?.sessionId);
  assert.doesNotMatch(String(nonCodexCalls[0]?.sessionId ?? ""), /^nt-p1-/);
  assert.equal(nonCodexCalls[0]?.transport, "auto");
  assert.equal(nonCodexCalls[0]?.maxRetries, undefined, "Non-Codex providers must retain default Pi retry settings");
});

function codexToolCallSseResponse(name: string, args: Record<string, unknown>, callId: string): Response {
  const item = {
    type: "function_call",
    id: `fc_${callId}`,
    call_id: callId,
    name,
    arguments: JSON.stringify(args),
    status: "completed",
  };
  const events = [
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } },
    { type: "response.function_call_arguments.delta", output_index: 0, delta: item.arguments },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: `resp_${callId}`,
        status: "completed",
        output: [item],
        usage: {
          input_tokens: 3000,
          input_tokens_details: { cached_tokens: 2048 },
          output_tokens: 40,
          total_tokens: 3040,
        },
      },
    },
  ];
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

test("StoryEngine 3-lens Editorial review over Codex SSE uses separate stable specialist cache keys while isolating planner keys", async (t) => {
  const f = await createSkillsFixture(t);
  await mkdir(join(f.storyRoot, "characters"), { recursive: true });
  await mkdir(join(f.storyRoot, "creative-direction"), { recursive: true });
  await writeFile(
    join(f.storyRoot, "characters/mara.md"),
    "---\nschema: '0.1'\ntype: character\nid: character.mara\ntitle: Mara\nstatus: draft\ndecisions: []\nmotivation: Keep the harbor lantern lit.\n---\nMara watches the harbor.\n",
  );
  await writeFile(
    join(f.storyRoot, "creative-direction/harbor.md"),
    "---\nschema: '0.1'\ntype: creative-direction\nid: creative-direction.harbor\ntitle: Harbor\nstatus: approved\ndecisions: []\npremise: A watchkeeper races the tide.\ncentral_conflict: Fog hides the reef.\ngenre: Mystery\ntone: Quiet tension\nplayer_experience: Warn the fleet.\nscope: One evening on the quay.\n---\nMara keeps watch until the fleet returns.\n",
  );
  const git = (...args: string[]) => execFileSync("git", args, { cwd: f.storyRoot, encoding: "utf8" }).trim();
  git("init", "-qb", "thread");
  git("config", "user.name", "Prefix Test");
  git("config", "user.email", "prefix@example.test");
  git("add", ".");
  git("commit", "-qm", "Initial Story");

  const { runtime: codexRuntime } = await createCodexRuntime(fakeCodexJwt("acct-engine", "tok-engine"));
  const wsStub = stubForbiddenWebSocket(t);

  const plannerKeys: string[] = [];
  const reviewerKeys: string[] = [];
  let seq = 0;
  let plannerCalls = 0;
  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = decodeFetchBody(init);
    const key = String(body.prompt_cache_key ?? "");
    const input = body.input as Array<{ type?: string; tools?: Array<{ name: string }> }>;
    const toolNames = (input[0]?.tools ?? []).map((tool) => tool.name);
    seq++;
    if (toolNames.includes("dispatch_units")) {
      plannerKeys.push(key);
      plannerCalls++;
      if (plannerCalls === 1) {
        return codexToolCallSseResponse(
          "dispatch_units",
          {
            units: [
              {
                title: "Final holistic review",
                objective: "Run final three-lens review.",
                skills: ["nt-narrative-composition"],
                review: "final",
                reviewOnly: true,
              },
            ],
          },
          `plan_${seq}`,
        );
      }
      return codexToolCallSseResponse("complete_turn", { response: "Done." }, `plan_${seq}`);
    }
    if (toolNames.includes("submit_review")) {
      assert.ok(!toolNames.includes("write") && !toolNames.includes("edit") && !toolNames.includes("bash"));
      reviewerKeys.push(key);
      return codexToolCallSseResponse(
        "submit_review",
        { verdict: "pass", summary: "Clean review.", blockers: [], dispositions: [], suggestions: [] },
        `rev_${seq}`,
      );
    }
    throw new Error(`Unexpected tool set: ${toolNames.join(",")}`);
  });

  const engine = new StoryEngine({
    runtime: createPiRuntimeProvider({
      sessionsDir: f.sessionsDir,
      suppressAmbientHostCredentials: true,
      modelRuntime: () => codexRuntime,
    }),
    checkpointPath: join(f.root, "turns.sqlite"),
    skillsDir: f.skillsDir,
    roles: {
      planner: { model: "openai-codex/gpt-6.2-sol", thinking: "medium" },
      author: { model: "openai-codex/gpt-6-luna", thinking: "high" },
      reviewer: { model: "openai-codex/gpt-6.2-sol", thinking: "medium" },
    },
    tracing: { enabled: false },
  });
  t.after(() => engine.close());

  const state = await engine.startTurn({
    ownerId: "owner-engine",
    threadId: "thread-final-review",
    storyRoot: f.storyRoot,
    objective: "Run final holistic review.",
    mode: "autonomous",
  });
  assert.equal(state.pendingAuthorPrompt, null);
  assert.equal(wsStub.getAttempts(), 0);
  assert.equal(plannerKeys.length, 2);
  assert.equal(new Set(plannerKeys).size, 1);
  assert.equal(reviewerKeys.length, 3);
  assert.equal(new Set(reviewerKeys).size, 3, "Each distinct specialist methodology has its own cache key");
  assert.notEqual(plannerKeys[0], reviewerKeys[0], "Planner and reviewer must use separate cache keys");
});

test("assigned Editorial procedure is preloaded once and its revision invalidates only the compatible specialist template", async t => {
  const { skillsDir, inventory } = await createSkillsFixture(t);
  const skills = [inventory.get("nt-catalog"), inventory.get("nt-narrative-review")];
  const continuity = await buildRoleMethodology("reviewer", skills, "continuity.md");
  const craft = await buildRoleMethodology("reviewer", skills, "narrative-craft.md");
  assert.match(continuity.fullPrompt, /# continuity\.md procedure/);
  assert.doesNotMatch(continuity.fullPrompt, /# (narrative-craft|player-experience)\.md procedure/);
  assert.match(craft.fullPrompt, /# narrative-craft\.md procedure/);
  assert.notEqual(continuity.primedFingerprint, craft.primedFingerprint);
  assert.equal((await buildRoleMethodology("reviewer", skills, "continuity.md")).fullFingerprint, continuity.fullFingerprint);
  await writeFile(join(skillsDir, "nt-narrative-review/references/narrative-craft.md"), "# Updated craft");
  assert.equal((await buildRoleMethodology("reviewer", skills, "continuity.md")).fullFingerprint, continuity.fullFingerprint);
  assert.notEqual((await buildRoleMethodology("reviewer", skills, "narrative-craft.md")).fullFingerprint, craft.fullFingerprint);
  const standard = await buildRoleMethodology("reviewer", skills);
  assert.doesNotMatch(standard.fullPrompt, /Assigned specialist review procedure/);
  for (const name of ["continuity.md", "narrative-craft.md", "player-experience.md"]) {
    assert.ok(standard.fullPrompt.includes("skill://nt-narrative-review/references/" + name));
  }
});
