import { describe, expect, test } from "vitest";
import { Notifier, deliveryIdFor } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-stillneeded-padded-id", () => {
  test("notify-stillneeded-padded-id", async () => {
    { const store = new MemoryNotifyStore(); const { item } = await store.addItem({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal", summary: "hi" }, 1000); const id = deliveryIdFor("p1", [item.id]); await store.recordDelivery({ deliveryId: id, personId: "p1", itemIds: [item.id], target: "imessage", countsTowardCap: true, sentAt: 1000 }, 2); const notifier = new Notifier(store, { get: () => undefined }); await expect(notifier.stillNeeded(` ${id} `, 2000)).resolves.toBe(true); }
    { const notifier2 = new Notifier(new MemoryNotifyStore(), { get: () => undefined }); await expect(notifier2.stillNeeded(" ntf_missing ", 2000)).resolves.toBe(false); }
  });
});
