import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";
import { Notifier } from "../src/scheduler.ts";

describe("notify-recordsent-ntf-spelling", () => {
  test("notify-recordsent-ntf-spelling", async () => {
    const notifier = new Notifier(new MemoryNotifyStore(), { get: () => undefined }); await expect(notifier.recordSent({ personId: "p1", app: "friends", eventType: "plan", subjectId: "s1", urgency: "requested" as const, summary: "Dinner at 7." }, { deliveryId: "NTF_abc", channel: "imessage", countsTowardCap: false, sentAt: 1000 })).rejects.toThrow(/ntf_/);
    await expect(notifier.recordSent({ personId: "p1", app: "friends", eventType: "plan", subjectId: "s1", urgency: "requested" as const, summary: "Dinner at 7." }, { deliveryId: "ext_1", channel: "imessage", countsTowardCap: false, sentAt: 1000 })).resolves.toMatchObject({ created: true });
  });
});
