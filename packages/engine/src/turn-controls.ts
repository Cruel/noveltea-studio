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

export type TurnPausePrompt =
  | { readonly kind: "turn_pause"; readonly reason: "requested" }
  | { readonly kind: "turn_pause"; readonly reason: "budget"; readonly limit: BudgetLimit };

export class TurnActivity<TState = unknown> {
  readonly controller = new AbortController();
  pauseRequested = false;
  accepting = true;
  liveState: TState | null = null;
  liveUsage: (() => TurnUsage) | null = null;

  constructor(readonly steering: SteeringQueue, readonly resuming = false) {}
}

export class SteeringQueue {
  #pending: { id: string; message: string; status: Steering["status"] }[] = [];

  enqueue(message: string): Steering {
    const entry = { id: randomUUID(), message, status: "pending" as Steering["status"] };
    this.#pending.push(entry);
    return Object.freeze({ id: entry.id, message, get status() { return entry.status; } });
  }

  pending(): Steering[] {
    return this.#pending.map(({ id, message, status }) => ({ id, message, status }));
  }

  get hasPending(): boolean {
    return this.#pending.length > 0;
  }

  async deliver<T>(plan: (messages: readonly string[]) => Promise<T | undefined>): Promise<T | undefined> {
    const entries = this.#pending.splice(0);
    for (const entry of entries) entry.status = "delivered";
    let result: T | undefined;
    try {
      result = await plan(entries.map(({ message }) => message));
      return result;
    } finally {
      if (result === undefined) {
        for (const entry of entries) entry.status = "pending";
        this.#pending = [...entries, ...this.#pending];
      }
    }
  }
}
