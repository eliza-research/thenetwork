import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-store-recorddelivery-uppercase-ntf", () => {
  test("notify-store-recorddelivery-uppercase-ntf", async () => {
    const store = new MemoryNotifyStore(); await expect(store.recordDelivery({ deliveryId: "NTF_abc", personId: "p1", itemIds: [], target: "sms", countsTowardCap: true, sentAt: 5000 }, 2)).resolves.toBe(false); await expect(store.pendingDeliveries("p1")).resolves.toEqual([]);
    await expect(store.recordDelivery({ deliveryId: "ext_1", personId: "p1", itemIds: [], target: "sms", countsTowardCap: true, sentAt: 5000 }, 2)).resolves.toBe(true);
  });
});
