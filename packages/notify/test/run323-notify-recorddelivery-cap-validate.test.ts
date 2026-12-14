import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-recorddelivery-cap-validate", async () => {
  test("notify-recorddelivery-cap-validate", () => {
    const store = new MemoryNotifyStore();
    const { item } = await store.addItem({ personId: "p1", app: "ntwrk", eventType: "e", subjectId: "s", urgency: "normal", summary: "hi" } as never, 1000);
    const delivery = { deliveryId: "ntf_abc", personId: "p1", itemIds: [item.id], target: "sms", countsTowardCap: true, sentAt: 2000 } as never;
    await expect(store.recordDelivery(delivery, 1.5)).rejects.toThrow(RangeError);
    await expect(store.recordDelivery(delivery, Number.NaN)).rejects.toThrow(RangeError);
    await expect(store.recordDelivery(delivery, 2)).resolves.toBe(true);
  });
});
