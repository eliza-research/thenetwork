import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-pendingdeliveries-order", () => {
  test("notify-pendingdeliveries-order", async () => {
    const store = new MemoryNotifyStore(); const rec = (deliveryId: string, sentAt: number) => ({ deliveryId, personId: "p1", itemIds: [], target: "sms" as const, countsTowardCap: false, sentAt });
    await store.recordDelivery(rec("ext_2", 2000), 2); await store.recordDelivery(rec("ext_1", 1000), 2);
    expect((await store.pendingDeliveries("p1")).map(d => d.deliveryId)).toEqual(["ext_1", "ext_2"]);
  });
});
