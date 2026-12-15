import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-store-recorddelivery-itemlist", () => {
  test("notify-store-recorddelivery-itemlist", async () => {
    { const store = new MemoryNotifyStore(); await expect(store.recordDelivery({ deliveryId: "d1", personId: "p1", itemIds: "inb_1", target: "sms", countsTowardCap: true, sentAt: 1000 } as never, 2)).resolves.toBe(false); await expect(store.capSendsSince("p1", 0)).resolves.toEqual([]); }
    { const store2 = new MemoryNotifyStore(); const r = await store2.addItem({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, 500); await expect(store2.recordDelivery({ deliveryId: "d2", personId: "p1", itemIds: [r.item.id], target: "sms", countsTowardCap: true, sentAt: 1000 }, 2)).resolves.toBe(true); }
  });
});
