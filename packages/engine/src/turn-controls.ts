import { randomUUID } from "node:crypto";
import type { ReviewFeedback, ReviewLens } from "./editorial-review.js";
import type { RoleProfiles } from "./pi-runtime.js";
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
  /** Atomically mark pending items delivered and associate them with one unacknowledged batch. */
  drainPending(key: ThreadKey, deliveryId: string): Promise<readonly Steering[]>;
  /** Atomically acknowledge the checkpointed batch, or restore any other unacknowledged batch to pending. Idempotent. */
  settleDelivery(key: ThreadKey, checkpointedDeliveryId: string | null): Promise<void>;
  requeue(key: ThreadKey, items: readonly Steering[]): Promise<void>;
}

export type TurnPausePrompt =
  | { readonly kind: "turn_pause"; readonly reason: "requested" }
  | { readonly kind: "turn_pause"; readonly reason: "budget"; readonly limit: BudgetLimit };

export class TurnActivity<TState = unknown> {
  readonly controller = new AbortController();
  pauseRequested = false;
  accepting = true;
  readonly activeNodes = new Set<string>();
  liveState: TState | null = null;
  liveReviewLenses: Partial<Record<ReviewLens, ReviewFeedback>> = {};
  liveUsage: (() => TurnUsage) | null = null;

  constructor(readonly steering: SteeringAccess, readonly resuming = false, readonly roleProfiles?: RoleProfiles) {}
}

type QueueEntry = { id: string; message: string; status: Steering["status"] };

class SteeringQueue {
  #pending: QueueEntry[] = [];
  #delivery: { id: string; items: QueueEntry[] } | null = null;

  enqueue(message: string): Steering {
    const entry = { id: randomUUID(), message, status: "pending" as Steering["status"] };
    this.#pending.push(entry);
    return Object.freeze({ id: entry.id, message, get status() { return entry.status; } });
  }

  pending(): Steering[] {
    return this.#pending.map(({ id, message, status }) => ({ id, message, status }));
  }

  drain(deliveryId: string): Steering[] {
    if (this.#delivery) throw new Error("Settle the previous Steering delivery before draining.");
    const entries = this.#pending.splice(0);
    for (const entry of entries) entry.status = "delivered";
    if (entries.length) this.#delivery = { id: deliveryId, items: entries };
    return entries;
  }

  settle(deliveryId: string | null) {
    const delivery = this.#delivery;
    if (!delivery) return;
    if (delivery.id === deliveryId) this.#delivery = null;
    else this.requeue(delivery.items);
  }

  requeue(items: readonly Steering[]) {
    const ids = new Set(items.map(({ id }) => id));
    const entries = (this.#delivery?.items ?? []).filter(({ id }) => ids.has(id));
    if (this.#delivery) {
      this.#delivery.items = this.#delivery.items.filter(({ id }) => !ids.has(id));
      if (!this.#delivery.items.length) this.#delivery = null;
    }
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

  async drainPending(key: ThreadKey, deliveryId: string): Promise<readonly Steering[]> {
    return this.#queues.get(this.#key(key))?.drain(deliveryId) ?? [];
  }

  async settleDelivery(key: ThreadKey, checkpointedDeliveryId: string | null): Promise<void> {
    this.#queues.get(this.#key(key))?.settle(checkpointedDeliveryId);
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

  async settle(checkpointedDeliveryId: string | null): Promise<void> {
    await this.store.settleDelivery(this.key, checkpointedDeliveryId);
  }

  async deliver<T>(plan: (messages: readonly string[]) => Promise<T | undefined>):
    Promise<{ result: T | undefined; deliveryId: string | null }> {
    await Promise.allSettled(this.#writes);
    const deliveryId = randomUUID();
    const entries = await this.store.drainPending(this.key, deliveryId);
    let result: T | undefined;
    try {
      result = await plan(entries.map(({ message }) => message));
      return { result, deliveryId: result !== undefined && entries.length ? deliveryId : null };
    } finally {
      if (result === undefined && entries.length) {
        await this.store.requeue(this.key, entries);
      }
    }
  }
}
