import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";
import { Notifier } from "../src/scheduler.ts";

describe("notify-store-adddelivered-uppercase-ntf", () => {
  test("notify-store-adddelivered-uppercase-ntf", async () => {
    const store = new MemoryNotifyStore(); await expect(store.addDelivered({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, { deliveryId: "NTF_abc", target: "sms", countsTowardCap: true, sentAt: 5000 })).rejects.toThrow(/scheduler/); await expect(store.pendingDeliveries("p1")).resolves.toEqual([]);
    const delivered = await store.addDelivered({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, { deliveryId: "ext_1", target: "sms", countsTowardCap: true, sentAt: 5000 }); expect(delivered.created).toBe(true);
    const notifier = new Notifier(new MemoryNotifyStore(), { get: () => undefined });
    await expect(notifier.recordSent({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, { deliveryId: " NTF_abc ", channel: "sms" as never, countsTowardCap: true, sentAt: 5000 })).rejects.toThrow(/scheduler/);
  });
});
