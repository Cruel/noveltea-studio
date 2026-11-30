import { Send, type StateSnapshot } from "@langchain/langgraph";
import type { BaseCheckpointSaver, CheckpointTuple } from "@langchain/langgraph";
import { plannerReset, type LensResult } from "./turn-state.js";

// LangGraph 1.7.5 compatibility boundary. Public updateState cannot transfer
// a historical checkpoint and its pending tasks to a different Thread ID.
// Keep serialized channel and interrupt assumptions here, guarded by the
// approval-pause and parallel-review fork integration tests.
function buildForkChannelValues(
  rawValues: Record<string, unknown>,
  targetThreadId: string,
  forked: { readonly storyRoot: string; readonly branchRef: string; readonly draftRefs: readonly string[] },
): Record<string, unknown> {
  const bindings = {
    threadId: targetThreadId,
    storyRoot: forked.storyRoot,
    branchRef: forked.branchRef,
    draftRefs: forked.draftRefs,
    ...plannerReset,
    writerSessionId: null,
    reviewerSessionIds: {},
    rescueRef: null,
  };
  const channelValues: Record<string, unknown> = { ...rawValues, ...bindings };
  if (Array.isArray(channelValues.lensResults)) {
    channelValues.lensResults = (channelValues.lensResults as LensResult[])
      .map(({ reviewerSession: _session, ...result }) => result);
  }
  if (Array.isArray(channelValues.__pregel_tasks)) {
    channelValues.__pregel_tasks = channelValues.__pregel_tasks.map((task) => {
      if (!task || typeof task !== "object" || !("node" in task) || !("args" in task)) return task;
      const send = task as { node: string; args: unknown };
      if (!send.args || typeof send.args !== "object" || !("state" in send.args)) return task;
      const args = send.args as { state?: Record<string, unknown> };
      if (!args.state || typeof args.state !== "object") return task;
      return new Send(send.node, {
        ...args,
        state: {
          ...args.state,
          ...bindings,
        },
      });
    });
  }
  return channelValues;
}

export async function copyForkCheckpoint(
  checkpointer: BaseCheckpointSaver,
  targetKey: string,
  targetThreadId: string,
  selected: StateSnapshot,
  sourceTuple: CheckpointTuple,
  forked: { readonly storyRoot: string; readonly branchRef: string; readonly draftRefs: readonly string[] },
): Promise<void> {
  const forkedCheckpoint = {
    ...sourceTuple.checkpoint,
    channel_values: buildForkChannelValues(
      sourceTuple.checkpoint.channel_values ?? {},
      targetThreadId,
      forked,
    ),
    channel_versions: { ...(sourceTuple.checkpoint.channel_versions ?? {}) },
    versions_seen: structuredClone(sourceTuple.checkpoint.versions_seen ?? {}),
  };
  const savedConfig = await checkpointer.put(
    { configurable: { thread_id: targetKey, checkpoint_ns: "" } },
    forkedCheckpoint,
    {
      ...(sourceTuple.metadata ?? { source: "fork", step: 0 }),
      parents: {},
    },
    forkedCheckpoint.channel_versions,
  );
  if (selected.next.includes("await_author") && sourceTuple.pendingWrites?.length) {
    const writesByTask = new Map<string, [string, unknown][]>();
    for (const [taskId, channel, value] of sourceTuple.pendingWrites) {
      if (channel !== "__interrupt__") continue;
      const list = writesByTask.get(taskId) ?? [];
      list.push([channel, value]);
      writesByTask.set(taskId, list);
    }
    for (const [taskId, writes] of writesByTask) {
      await checkpointer.putWrites(savedConfig, writes, taskId);
    }
  }
}
