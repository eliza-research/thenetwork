import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-recorddelivery-padded-id", () => {
  test("notify-recorddelivery-padded-id", async () => {
    const store = new MemoryNotifyStore(); const { item } = await store.addItem({ personId: "p1", app: "friends", eventType: "plan", subjectId: "dinner", urgency: "normal", summary: "Dinner" }, 1000); expect(await store.recordDelivery({ deliveryId: " d1 ", personId: "p1", itemIds: [item.id], target: "sms", countsTowardCap: false, sentAt: 2000 }, 2)).toBe(true); expect((await store.getDelivery("d1"))?.deliveryId).toBe("d1"); expect((await store.getItems([item.id]))[0]?.deliveryId).toBe("d1");
    expect(await store.recordDelivery({ deliveryId: "d1", personId: "p1", itemIds: [item.id], target: "sms", countsTowardCap: false, sentAt: 3000 }, 2)).toBe(false);
  });
});
