import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-delivery-cross-person", () => {
  test("notify-delivery-cross-person", () => {
    const store = new MemoryNotifyStore();
    const { item } = await store.addItem({ personId: "p1", app: "ntwrk", eventType: "e", subjectId: "s", urgency: "normal", summary: "hi" } as never, 1000);
    await store.recordDelivery({ deliveryId: "ext_1", personId: "p2", itemIds: [item.id], target: "imessage", countsTowardCap: false, sentAt: 2000 }, 2);
    expect((await store.getItems([item.id]))[0]?.notifiedAt).toBeUndefined();
    await store.recordDelivery({ deliveryId: "ext_2", personId: "p1", itemIds: [item.id], target: "imessage", countsTowardCap: false, sentAt: 3000 }, 2);
    expect((await store.getItems([item.id]))[0]?.notifiedAt).toBe(3000);
  });
});
