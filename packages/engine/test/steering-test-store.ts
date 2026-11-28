import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import type { Steering, SteeringStore, ThreadKey } from "../src/index.js";

type StoredSteering = Steering & { deliveryId: string | null };

/** Single-writer, atomic-file test adapter; reconstructed after process death. */
export function fileSteeringStore(path: string, expectedKey: ThreadKey) {
  const read = async (): Promise<StoredSteering[]> => JSON.parse(await readFile(path, "utf8"));
  async function save(entries: StoredSteering[]) {
    const temp = path + ".tmp";
    await writeFile(temp, JSON.stringify(entries));
    await rename(temp, path);
  }
  function checkKey(key: ThreadKey) {
    assert.equal(key.ownerId, expectedKey.ownerId);
    assert.equal(key.threadId, expectedKey.threadId);
  }
  const store: SteeringStore = {
    async enqueue(input) {
      checkKey(input);
      const item = { id: randomUUID(), message: input.message, status: "pending", deliveryId: null } as const;
      await save([...await read(), item]);
      return item;
    },
    async listPending(key) {
      checkKey(key);
      return (await read()).filter((item) => item.status === "pending");
    },
    async drainPending(key, deliveryId) {
      checkKey(key);
      const entries = await read();
      assert.ok(entries.every((item) => item.deliveryId === null), "previous delivery must be settled");
      const next = entries.map((item): StoredSteering => item.status === "pending"
        ? { ...item, status: "delivered", deliveryId } : item);
      await save(next);
      return next.filter((item) => item.deliveryId === deliveryId);
    },
    async settleDelivery(key, checkpointedDeliveryId) {
      checkKey(key);
      const entries = await read();
      if (!entries.some((item) => item.deliveryId !== null)) return;
      await save(entries.map((item): StoredSteering => item.deliveryId === null ? item : {
        ...item, deliveryId: null, status: item.deliveryId === checkpointedDeliveryId ? "delivered" : "pending",
      }));
    },
    async requeue(key, items) {
      checkKey(key);
      const ids = new Set(items.map(({ id }) => id));
      await save((await read()).map((item): StoredSteering =>
        ids.has(item.id) && item.deliveryId !== null ? { ...item, status: "pending", deliveryId: null } : item));
    },
  };
  return { store, read };
}
