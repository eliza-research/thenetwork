import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-actondelivery-nan-at", () => {
  test("notify-actondelivery-nan-at", async () => {
    const store = new MemoryNotifyStore(); const item = (await store.addItem({ personId: "p1", app: "friends", eventType: "plan", subjectId: "s1", urgency: "normal", summary: "hi" }, 1000)).item;
    await store.recordDelivery({ deliveryId: "ext_1", personId: "p1", itemIds: [item.id], target: "claude", countsTowardCap: false, sentAt: 2000 }, 2);
    await expect(store.actOnDelivery("ext_1", "claude", Number.NaN)).rejects.toThrow(/finite/); expect((await store.getDelivery("ext_1"))?.outcome).toBeUndefined();
    expect(await store.actOnDelivery("ext_1", "claude", 3000)).toBe(true); expect((await store.signals("p1"))[0]?.lastUsedAt).toBe(3000);
  });
});
