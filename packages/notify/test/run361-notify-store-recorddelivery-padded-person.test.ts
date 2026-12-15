import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-store-recorddelivery-padded-person", () => {
  test("notify-store-recorddelivery-padded-person", async () => {
    { const store = new MemoryNotifyStore(); await expect(store.recordDelivery({ deliveryId: "ext_1", personId: " p1 ", itemIds: [], target: "sms", countsTowardCap: true, sentAt: 5000 }, 2)).resolves.toBe(true); await expect(store.capSendsSince("p1", 0)).resolves.toEqual([5000]); await expect(store.pendingDeliveries("p1")).resolves.toHaveLength(1); }
    { await expect(store.capSendsSince("p2", 0)).resolves.toEqual([]); }
  });
});
