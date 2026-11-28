import { randomUUID } from "node:crypto";
import type { BudgetLimit, TurnUsage } from "./turn-budget.js";

export interface ThreadKey {
  readonly ownerId: string;
  readonly threadId: string;
}

export interface SteeringInput extends ThreadKey {
  readonly message: string;
}

export interface Steering {
  readonly id: string;
  readonly message: string;
  readonly status: "pending" | "delivered";
}

/** Storage owns atomic pending/delivered transitions scoped by owner and Thread. */
export interface SteeringStore {
  enqueue(input: SteeringInput): Promise<Steering>;
  listPending(key: ThreadKey): Promise<readonly Steering[]>;
  drainPending(key: ThreadKey): Promise<readonly Steering[]>;
  requeue(key: ThreadKey, items: readonly Steering[]): Promise<void>;
}

export type TurnPausePrompt =
  | { readonly kind: "turn_pause"; readonly reason: "requested" }
  | { readonly kind: "turn_pause"; readonly reason: "budget"; readonly limit: BudgetLimit };

export class TurnActivity<TState = unknown> {
  readonly controller = new AbortController();
  pauseRequested = false;
  accepting = true;
  liveState: TState | null = null;
  liveUsage: (() => TurnUsage) | null = null;

  constructor(readonly steering: SteeringAccess, readonly resuming = false) {}
}

class SteeringQueue {
  #pending: { id: string; message: string; status: Steering["status"] }[] = [];

  enqueue(message: string): Steering {
    const entry = { id: randomUUID(), message, status: "pending" as Steering["status"] };
    this.#pending.push(entry);
    return Object.freeze({ id: entry.id, message, get status() { return entry.status; } });
  }

  pending(): Steering[] {
    return this.#pending.map(({ id, message, status }) => ({ id, message, status }));
  }

  drain(): Steering[] {
    const entries = this.#pending.splice(0);
    for (const entry of entries) entry.status = "delivered";
    return entries;
  }

  requeue(items: readonly Steering[]) {
    const entries = items as { id: string; message: string; status: Steering["status"] }[];
    for (const entry of entries) entry.status = "pending";
    this.#pending = [...entries, ...this.#pending];
  }
}

/** Default store keeps the original synchronous enqueue handle and queue lifetime. */
export class InMemorySteeringStore implements SteeringStore {
  readonly #queues = new Map<string, SteeringQueue>();

  #key({ ownerId, threadId }: ThreadKey): string {
    return JSON.stringify([ownerId, threadId]);
  }

  #queue(key: ThreadKey): SteeringQueue {
    const id = this.#key(key);
    let queue = this.#queues.get(id);
    if (!queue) {
      queue = new SteeringQueue();
      this.#queues.set(id, queue);
    }
    return queue;
  }

  enqueueSync(input: SteeringInput): Steering {
    return this.#queue(input).enqueue(input.message);
  }

  async enqueue(input: SteeringInput): Promise<Steering> {
    return this.enqueueSync(input);
  }

  async listPending(key: ThreadKey): Promise<readonly Steering[]> {
    return this.#queues.get(this.#key(key))?.pending() ?? [];
  }

  async drainPending(key: ThreadKey): Promise<readonly Steering[]> {
    return this.#queues.get(this.#key(key))?.drain() ?? [];
  }

  async requeue(key: ThreadKey, items: readonly Steering[]): Promise<void> {
    this.#queue(key).requeue(items);
  }

  clear(key: ThreadKey): void {
    this.#queues.delete(this.#key(key));
  }
}

/** Bind the store to one Thread, retaining synchronous local enqueue compatibility. */
export class SteeringAccess {
  readonly #writes = new Set<Promise<Steering>>();

  constructor(
    readonly key: ThreadKey,
    readonly store: SteeringStore,
    private readonly defaultStore?: InMemorySteeringStore,
  ) {}

  enqueue(message: string): Steering | Promise<Steering> {
    if (this.defaultStore) return this.defaultStore.enqueueSync({ ...this.key, message });
    const write = this.store.enqueue({ ...this.key, message });
    this.#writes.add(write);
    void write.then(() => this.#writes.delete(write), () => this.#writes.delete(write));
    return write;
  }

  async pending(): Promise<readonly Steering[]> {
    await Promise.allSettled(this.#writes);
    return this.store.listPending(this.key);
  }

  async deliver<T>(plan: (messages: readonly string[]) => Promise<T | undefined>): Promise<T | undefined> {
    await Promise.allSettled(this.#writes);
    const entries = await this.store.drainPending(this.key);
    let result: T | undefined;
    try {
      result = await plan(entries.map(({ message }) => message));
      return result;
    } finally {
      if (result === undefined && entries.length) {
        await this.store.requeue(this.key, entries);
      }
    }
  }
}
