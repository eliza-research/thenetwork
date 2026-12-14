import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-actondelivery-before-sent", async () => {
  test("notify-actondelivery-before-sent", () => {
    const store = new MemoryNotifyStore();
    const { item } = await store.addItem({ personId: "p1", app: "ntwrk", eventType: "e", subjectId: "s", urgency: "normal", summary: "hi" } as never, 1000);
    await store.recordDelivery({ deliveryId: "ext_1", personId: "p1", itemIds: [item.id], target: "sms", countsTowardCap: false, sentAt: 2000 } as never, 2);
    expect(await store.actOnDelivery("ext_1", "sms", 1000)).toBe(false);
    expect(await store.actOnDelivery("ext_1", "sms", Number.NaN)).toBe(false);
    expect(await store.pendingDeliveries("p1")).toHaveLength(1);
    expect(await store.actOnDelivery("ext_1", "sms", 3000)).toBe(true);
  });
});
