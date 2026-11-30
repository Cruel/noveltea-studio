import assert from "node:assert/strict";
import type { AuthorResponseInput } from "../src/index.js";
import { openThreadWorktree } from "../src/thread-worktree.js";

export async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Request ${init?.method ?? "GET"} ${url} failed (${response.status}): ${text}`);
  }
  return text ? (JSON.parse(text) as T) : (undefined as T);
}

export async function waitStudioRun(baseUrl: string, threadId: string, body: unknown): Promise<Record<string, unknown>> {
  const result = await requestJson<Record<string, unknown>>(`${baseUrl}/threads/${threadId}/runs/wait`, {
    method: "POST",
    body: JSON.stringify(body),
  });
  if ("__error__" in result) {
    throw new Error(`Studio run failed: ${JSON.stringify(result.__error__)}`);
  }
  return result;
}


export interface StudioCheckpoint {
  checkpoint_id: string;
  checkpoint_ns: string;
}

export async function forkStudioCheckpoint(input: {
  baseUrl: string;
  assistantId: string;
  sourceThreadId: string;
  checkpoint: StudioCheckpoint;
  sourceStoryRoot: string;
  targetStoryRoot: string;
  resume: AuthorResponseInput;
}) {
  const { baseUrl, assistantId, sourceThreadId, checkpoint } = input;
  const post = <T>(path: string, body: unknown) => requestJson<T>(`${baseUrl}${path}`, {
    method: "POST", body: JSON.stringify(body),
  });
  const source = await requestJson<{
    next: string[];
    values: { storyRoot: string; commitSha: string; draftSha: string; activeUnits: Array<{ draftStep: string }> };
  }>(`${baseUrl}/threads/${sourceThreadId}/state/${checkpoint.checkpoint_id}`);
  assert.deepEqual(source.next, ["await_author"]);
  assert.equal(source.values.storyRoot, input.sourceStoryRoot);
  const { commitSha, draftSha, activeUnits } = source.values;
  assert.ok(draftSha, "Expected a staged draft at the Studio checkpoint");

  const sourceWorktree = await openThreadWorktree(input.sourceStoryRoot);
  const { thread_id: threadId } = await post<{ thread_id: string }>(`/threads/${sourceThreadId}/copy`, {});
  const forked = await sourceWorktree.forkWorktree({
    targetStoryRoot: input.targetStoryRoot,
    targetBranch: `thread-${threadId}`,
    targetThreadId: threadId,
    commitSha,
    draftSha,
    draftStep: activeUnits[0]?.draftStep,
  });
  const targetWorktree = await openThreadWorktree(forked.storyRoot);
  assert.equal((await targetWorktree.head()).commitSha, commitSha);
  assert.ok(await targetWorktree.matchesTree(draftSha), "Forked worktree must match the Studio draft exactly");

  // Studio copies the Thread's history. Select the requested checkpoint in the
  // copy, clear any prior resume writes, and bind it to the isolated worktree
  // before the next node runs.
  const { checkpoint: targetCheckpoint } = await post<{ checkpoint: StudioCheckpoint }>(
    `/threads/${threadId}/state`,
    { checkpoint: { checkpoint_id: checkpoint.checkpoint_id, checkpoint_ns: checkpoint.checkpoint_ns }, values: null },
  );
  await waitStudioRun(baseUrl, threadId, {
    assistant_id: assistantId,
    checkpoint: targetCheckpoint,
    command: {
      update: {
        threadId,
        storyRoot: forked.storyRoot,
        branchRef: forked.branchRef,
        draftRefs: forked.draftRefs,
        writerSessionId: null,
        plannerSessionId: null,
        plannerContext: null,
        rescueRef: null,
      },
      resume: input.resume,
    },
  });
  return { threadId, commitSha, draftSha };
}
