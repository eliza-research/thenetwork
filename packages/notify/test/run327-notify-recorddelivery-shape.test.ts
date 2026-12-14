import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-recorddelivery-shape", () => {
  test("notify-recorddelivery-shape", async () => {
    const store = new MemoryNotifyStore(); const item = (await store.addItem({ personId: "p1", app: "friends", eventType: "plan", subjectId: "s1", urgency: "normal", summary: "hi" }, 1000)).item;
    await expect(store.recordDelivery({ deliveryId: "  ", personId: "p1", itemIds: [item.id], target: "imessage", countsTowardCap: false, sentAt: 2000 }, 2)).rejects.toThrow(/finite send time/);
    await expect(store.recordDelivery({ deliveryId: "ext_1", personId: "p1", itemIds: [item.id], target: "imessage", countsTowardCap: false, sentAt: Number.NaN }, 2)).rejects.toThrow(/finite send time/);
    expect((await store.getItems([item.id]))[0]?.notifiedAt).toBeUndefined();
    expect(await store.recordDelivery({ deliveryId: "ext_1", personId: "p1", itemIds: [item.id], target: "imessage", countsTowardCap: false, sentAt: 2000 }, 2)).toBe(true);
  });
});
