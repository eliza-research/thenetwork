import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-recordsent-channel", () => {
  test("notify-recordsent-channel", async () => {
    const store = new MemoryNotifyStore(); const notifier = new Notifier(store, { get: () => undefined });
    await expect(notifier.recordSent({ personId: "p1", app: "friends", eventType: "plan", subjectId: "s1", urgency: "normal", summary: "hi" }, { deliveryId: "ext_1", channel: "pigeon" as never, countsTowardCap: false, sentAt: 2000 })).rejects.toThrow(/channel/);
    expect(await store.unseen("p1", 3000)).toEqual([]);
    expect((await notifier.recordSent({ personId: "p1", app: "friends", eventType: "plan", subjectId: "s1", urgency: "normal", summary: "hi" }, { deliveryId: "ext_1", channel: "imessage", countsTowardCap: false, sentAt: 2000 })).created).toBe(true);
  });
});
