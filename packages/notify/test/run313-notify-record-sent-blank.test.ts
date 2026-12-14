import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts"; import { Notifier } from "../src/scheduler.ts";

describe("notify-record-sent-blank", () => {
  test("notify-record-sent-blank", () => {
    const n = new Notifier(new MemoryNotifyStore(), { get: () => undefined });
    await expect(n.recordSent({ personId: "p1", app: "friends", eventType: "plan", subjectId: "s1", urgency: "normal", summary: "hi" }, { deliveryId: "  ", channel: "sms", countsTowardCap: false, sentAt: NaN })).rejects.toThrow(/delivery id/);
  });
});
