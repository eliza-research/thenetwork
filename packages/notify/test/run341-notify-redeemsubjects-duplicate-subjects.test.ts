import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-redeemsubjects-duplicate-subjects", () => {
  test("notify-redeemsubjects-duplicate-subjects", async () => {
    const store = new MemoryNotifyStore(); const notifier = new Notifier(store, { get: () => undefined }); const a = await notifier.add({ personId: "p1", app: "friends", eventType: "intro", subjectId: "s1", urgency: "normal", summary: "one" }, 1000); const b = await notifier.add({ personId: "p1", app: "slop", eventType: "intro", subjectId: "s1", urgency: "normal", summary: "two" }, 1000); await store.insertToken({ token: "T-7F3K9Q", personId: "p1", itemIds: [a.item.id, b.item.id], issuedAt: 1000, expiresAt: 999999 }); expect(await notifier.redeemSubjects("p1", "claude", "T-7F3K9Q", 2000)).toEqual(["s1"]);
    expect(await notifier.redeemSubjects("p1", "claude", "T-ZZZZZZ", 2000)).toBeNull();
  });
});
