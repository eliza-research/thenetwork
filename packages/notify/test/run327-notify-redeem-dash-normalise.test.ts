import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-redeem-dash-normalise", () => {
  test("notify-redeem-dash-normalise", async () => {
    const store = new MemoryNotifyStore(); const notifier = new Notifier(store, { get: () => undefined });
    const item = (await notifier.add({ personId: "p1", app: "friends", eventType: "plan", subjectId: "s1", urgency: "normal", summary: "hi" }, 1000)).item;
    await store.insertToken({ token: "T-234567", personId: "p1", itemIds: [item.id], issuedAt: 1000, expiresAt: 100000 });
    expect(await notifier.redeemSubjects("p1", "claude", "T\u2013234567", 2000)).toEqual(["s1"]);
    expect(await notifier.redeemSubjects("p1", "claude", "\uff34-234567", 3000)).toEqual(["s1"]);
    expect(await notifier.redeemSubjects("p1", "claude", "T-234567", 4000)).toEqual(["s1"]);
  });
});
