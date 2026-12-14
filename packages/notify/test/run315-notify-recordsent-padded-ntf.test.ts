import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-recordsent-padded-ntf", () => {
  test("notify-recordsent-padded-ntf", () => {
    const n = new Notifier(new MemoryNotifyStore(), { get: async () => undefined });
    const input = { personId: "p1", app: "ntwrk", eventType: "x", subjectId: "s1", urgency: "normal", summary: "hi" } as never;
    await expect(n.recordSent(input, { deliveryId: " ntf_abc ", channel: "sms", countsTowardCap: false, sentAt: 0 })).rejects.toThrow(/ntf_/);
  });
});
