import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-expire-deliveries-backwards-at", () => {
  test("notify-expire-deliveries-backwards-at", async () => {
    const store = new MemoryNotifyStore(); await store.recordDelivery({ deliveryId: "d1", personId: "p1", itemIds: [], target: "sms", countsTowardCap: false, sentAt: 1000 }, 2); expect(await store.expireDeliveries(2000, 500)).toEqual([]); expect((await store.pendingDeliveries("p1")).length).toBe(1);
    expect((await store.expireDeliveries(2000, 3000)).length).toBe(1);
  });
});
