import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-digest-lookup-bare-string", () => {
  test("notify-digest-lookup-bare-string", async () => {
    { const store = new MemoryNotifyStore(); const recipient = { personId: "p1", to: "+12125550199", timeZone: "America/New_York", prefs: { channel: "imessage", explicit: "claude" }, proactiveAllowed: true } as never; const notifier = new Notifier(store, { get: () => recipient }, { isQuiet: () => false }); notifier.setAssistantUpdatesLookup(async () => "claude" as never); await notifier.setActive("p1", "claude", true); await notifier.add({ personId: "p1", app: "friends", eventType: "plan", subjectId: "s1", urgency: "requested", summary: "Dinner at 7." }, 1000); expect((await notifier.plan(2000)).sends[0]?.delivery).toMatchObject({ mode: "deeplink", assistant: "claude" }); }
    { const store = new MemoryNotifyStore(); const recipient = { personId: "p1", to: "+12125550199", timeZone: "America/New_York", prefs: { channel: "imessage", explicit: "claude" }, proactiveAllowed: true } as never; const notifier = new Notifier(store, { get: () => recipient }, { isQuiet: () => false }); notifier.setAssistantUpdatesLookup(async () => ["claude"] as never); await notifier.setActive("p1", "claude", true); await notifier.add({ personId: "p1", app: "friends", eventType: "plan", subjectId: "s1", urgency: "requested", summary: "Dinner at 7." }, 1000); expect((await notifier.plan(2000)).sends[0]?.delivery).toMatchObject({ mode: "deeplink", assistant: "claude" }); }
  });
});
