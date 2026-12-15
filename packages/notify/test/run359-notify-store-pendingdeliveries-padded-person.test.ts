import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-store-pendingdeliveries-padded-person", () => {
  test("notify-store-pendingdeliveries-padded-person", async () => {
    { const store = new MemoryNotifyStore(); await store.recordDelivery({ deliveryId: "ext_1", personId: "p1", itemIds: [], target: "sms", countsTowardCap: true, sentAt: 5000 }, 2); await expect(store.pendingDeliveries(" p1 ")).resolves.toHaveLength(1); }
    { await expect(store.pendingDeliveries("p2")).resolves.toEqual([]); }
  });
});
