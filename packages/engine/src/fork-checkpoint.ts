import { Send, type StateSnapshot } from "@langchain/langgraph";
import type { SqliteSaver } from "@langchain/langgraph-checkpoint-sqlite";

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
    writerSessionId: null,
    rescueRef: null,
  };
  const channelValues: Record<string, unknown> = { ...rawValues, ...bindings };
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
  checkpointer: SqliteSaver,
  targetKey: string,
  targetThreadId: string,
  selected: StateSnapshot,
  sourceTuple: NonNullable<Awaited<ReturnType<SqliteSaver["getTuple"]>>>,
  forked: { readonly storyRoot: string; readonly branchRef: string; readonly draftRefs: readonly string[] },
): Promise<void> {
  const forkedCheckpoint = {
    v: sourceTuple.checkpoint.v,
    id: sourceTuple.checkpoint.id,
    ts: sourceTuple.checkpoint.ts,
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
