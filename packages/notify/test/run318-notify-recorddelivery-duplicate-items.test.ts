import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-recorddelivery-duplicate-items", () => {
  test("notify-recorddelivery-duplicate-items", () => {
    const store = new MemoryNotifyStore();
    const { item } = await store.addItem({ personId: "p1", app: "ntwrk", eventType: "e", subjectId: "s", urgency: "normal", summary: "hi" } as never, 1000);
    await expect(store.recordDelivery({ deliveryId: "ntf_x", personId: "p1", itemIds: [item.id, item.id], target: "imessage", countsTowardCap: false, sentAt: 2000 }, 2)).resolves.toBe(true);
    await expect(store.recordDelivery({ deliveryId: "ntf_x", personId: "p1", itemIds: [item.id], target: "imessage", countsTowardCap: false, sentAt: 2000 }, 2)).resolves.toBe(false);
  });
});
