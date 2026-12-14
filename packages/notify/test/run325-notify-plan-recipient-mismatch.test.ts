import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-plan-recipient-mismatch", () => {
  test("notify-plan-recipient-mismatch", async () => {
    const store = new MemoryNotifyStore();
    const wrong = { personId: "p2", to: "+12125550102", timeZone: "UTC", prefs: { channel: "imessage" }, proactiveAllowed: true } as never;
    const notifier = new Notifier(store, { get: () => wrong }, { isQuiet: () => false });
    await notifier.add({ personId: "p1", app: "friends", eventType: "plan", subjectId: "s1", urgency: "requested", summary: "Dinner at 7." } as never, 1000);
    await expect(notifier.plan(1000)).resolves.toEqual({ sends: [], holds: [{ personId: "p1", reason: "error" }] });
  });
});
