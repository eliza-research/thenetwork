import { describe, expect, test } from "vitest";
import { PgNotifyStore } from "../src/pg-store.ts";

describe("notify-pg-assistantlink-validate", () => {
  test("notify-pg-assistantlink-validate", async () => {
    const sql = Object.assign(async () => [], { array: (v: unknown) => v, begin: async (fn: (tx: unknown) => unknown) => fn(sql) }); const store = new PgNotifyStore(sql as never); const delivery = (assistants: string[]) => ({ deliveryId: "ext_1", personId: "p1", itemIds: ["inb_1"], target: "claude", countsTowardCap: false, sentAt: 1000, assistantLink: { app: "friends", assistants, expiresAt: 2000, bodyHash: "a".repeat(64) } }) as never; await expect(store.recordDelivery(delivery(["bogus"]), 2)).rejects.toThrow(/assistantLink/);
    await expect(store.recordDelivery(delivery(["claude"]), 2)).resolves.toBe(false);
  });
});
