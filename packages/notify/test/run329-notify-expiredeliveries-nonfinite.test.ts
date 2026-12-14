import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-expiredeliveries-nonfinite", () => {
  test("notify-expiredeliveries-nonfinite", async () => {
    const store = new MemoryNotifyStore(); await store.recordDelivery({ deliveryId: "ext_1", personId: "p1", itemIds: [], target: "sms", countsTowardCap: false, sentAt: 1000 }, 2);
    expect(await store.expireDeliveries(2000, Number.NaN)).toEqual([]); expect((await store.pendingDeliveries("p1")).length).toBe(1);
    expect((await store.expireDeliveries(2000, 3000)).map(d => d.outcome)).toEqual(["ignored"]);
  });
});
