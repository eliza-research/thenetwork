import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";
import { Notifier } from "../src/scheduler.ts";

describe("notify-threadreply-channel", () => {
  test("notify-threadreply-channel", async () => {
    const store = new MemoryNotifyStore(); const notifier = new Notifier(store, { get: () => undefined }); const { item } = await notifier.add({ personId: "p1", app: "friends", eventType: "plan", subjectId: "s1", urgency: "requested" as const, summary: "Dinner at 7." }, 1000); await store.recordDelivery({ deliveryId: "ext_1", personId: "p1", itemIds: [item.id], target: "imessage", countsTowardCap: false, sentAt: 1000 }, 2); await expect(notifier.threadReply("p1", "bogus" as never, 2000)).rejects.toThrow(/unknown channel/); expect((await store.pendingDeliveries("p1")).length).toBe(1);
    await notifier.threadReply("p1", "imessage", 2000); expect((await store.pendingDeliveries("p1")).length).toBe(0);
  });
});
