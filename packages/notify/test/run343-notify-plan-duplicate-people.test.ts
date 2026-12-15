import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-plan-duplicate-people", () => {
  test("notify-plan-duplicate-people", async () => {
    { const store = new MemoryNotifyStore(); const recipient = { personId: "p1", to: "+12125550199", timeZone: "America/New_York", prefs: { channel: "imessage" }, proactiveAllowed: true } as never; const notifier = new Notifier(store, { get: () => recipient }, { isQuiet: () => false }); await notifier.add({ personId: "p1", app: "friends", eventType: "plan", subjectId: "s1", urgency: "requested", summary: "Dinner at 7." }, 1000); store.peopleWithPending = async () => ["p1", "p1"]; expect((await notifier.plan(2000)).sends).toHaveLength(1); }
    { const store = new MemoryNotifyStore(); const recipient = { personId: "p1", to: "+12125550199", timeZone: "America/New_York", prefs: { channel: "imessage" }, proactiveAllowed: true } as never; const notifier = new Notifier(store, { get: () => recipient }, { isQuiet: () => false }); await notifier.add({ personId: "p1", app: "friends", eventType: "plan", subjectId: "s1", urgency: "requested", summary: "Dinner at 7." }, 1000); expect((await notifier.plan(2000)).sends).toHaveLength(1); }
  });
});
