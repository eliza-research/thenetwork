import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-plan-blank-recipient", () => {
  test("notify-plan-blank-recipient", async () => {
    const now = Date.UTC(2026, 0, 15, 17); const store = new MemoryNotifyStore(); const recipient = { personId: "p1", to: "  ", timeZone: "America/New_York", prefs: { channel: "sms" }, proactiveAllowed: true }; const notifier = new Notifier(store, { get: async () => recipient as never }); await notifier.add({ personId: "p1", app: "friends", eventType: "plan", subjectId: "dinner", urgency: "requested", summary: "Dinner" }, now - 60_000); const planned = await notifier.plan(now); expect(planned.sends).toEqual([]); expect(planned.holds).toEqual([{ personId: "p1", reason: "error" }]);
    recipient.to = "+12125550199"; expect((await notifier.plan(now)).sends.length).toBe(1);
  });
});
