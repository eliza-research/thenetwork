import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-actondelivery-surface", () => {
  test("notify-actondelivery-surface", async () => {
    const store = new MemoryNotifyStore(); const { item } = await store.addItem({ personId: "p1", app: "friends", eventType: "plan", subjectId: "s1", urgency: "requested" as const, summary: "Dinner at 7." }, 1000); await store.recordDelivery({ deliveryId: "ext_1", personId: "p1", itemIds: [item.id], target: "imessage", countsTowardCap: false, sentAt: 1000 }, 2); expect(await store.actOnDelivery("ext_1", "bogus" as never, 2000)).toBe(false); expect((await store.pendingDeliveries("p1")).length).toBe(1);
    expect(await store.actOnDelivery("ext_1", "imessage", 2000)).toBe(true); expect((await store.pendingDeliveries("p1")).length).toBe(0);
  });
});
