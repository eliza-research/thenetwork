import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-getdelivery-padded-id", () => {
  test("notify-getdelivery-padded-id", async () => {
    const store = new MemoryNotifyStore(); const { item } = await store.addItem({ personId: "p1", app: "friends", eventType: "plan", subjectId: "s1", urgency: "requested" as const, summary: "Dinner at 7." }, 1000); await store.recordDelivery({ deliveryId: "ext_1", personId: "p1", itemIds: [item.id], target: "imessage", countsTowardCap: false, sentAt: 1000 }, 2); expect((await store.getDelivery(" ext_1 "))?.deliveryId).toBe("ext_1");
    expect((await store.getDelivery("ext_1"))?.deliveryId).toBe("ext_1"); expect(await store.getDelivery("ext_2")).toBeUndefined();
  });
});
