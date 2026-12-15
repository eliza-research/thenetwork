import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-digest-assistants-case", () => {
  test("notify-digest-assistants-case", async () => {
    const NOW = Date.UTC(2026, 9, 10, 16, 0); const store = new MemoryNotifyStore(); await store.setActive("p1", "claude", true); const recipient = { personId: "p1", to: "+12125550199", timeZone: "America/New_York", prefs: { channel: "imessage", explicit: "claude" }, proactiveAllowed: true } as never; const notifier = new Notifier(store, { get: () => recipient }); notifier.setAssistantUpdatesLookup(async () => [" Claude "] as never); await notifier.add({ personId: "p1", app: "friends", eventType: "plan", subjectId: "coffee", urgency: "urgent", summary: "Coffee tomorrow?" }, NOW - 10 * 60_000); const { sends } = await notifier.plan(NOW); expect(sends[0]!.delivery.mode).toBe("deeplink");
    const plain = new Notifier(store, { get: () => recipient }); plain.setAssistantUpdatesLookup(async () => ["claude"] as never); expect((await plain.plan(NOW)).sends[0]!.delivery.mode).toBe("deeplink");
  });
});
