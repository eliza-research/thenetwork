// spec/quietHours.md, "A quiet window includes its start and excludes its end"
// spec/outboundAdmission.md, "Replies, quiet hours and unanswered messages limit when a send can go out"
import { describe, expect, test } from "vitest";
import { Notifier, type Recipient } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";
import { queueSink } from "../src/wiring.ts";

// 21:30 in New York: outside this member's saved 22:00-07:00 window, inside the 21:00-09:00 default.
const AT_2130_NY = Date.UTC(2026, 9, 10, 1, 30);

describe("a queued digest keeps the member identity for the queue's quiet-hours re-check", () => {
  test("dispatch carries memberId to the sink and queueSink passes it to the queue", async () => {
    const store = new MemoryNotifyStore();
    const r: Recipient = {
      personId: "person-1", memberId: "member-1", to: "+12125550199", timeZone: "America/New_York",
      quietHours: [22, 7], prefs: { channel: "imessage" }, proactiveAllowed: true,
    };
    const notifier = new Notifier(store, { get: id => (id === r.personId ? r : undefined) });
    await notifier.add({
      personId: r.personId, app: "friends", eventType: "plan", subjectId: "dinner",
      urgency: "requested", summary: "Dinner at 7 is confirmed.",
    }, AT_2130_NY);

    const queued: unknown[] = [];
    const sink = queueSink({
      sql: null,
      enqueue: async (_tx: null, items: unknown[]) => { queued.push(...items); },
    });
    const { sent, holds } = await notifier.dispatch(AT_2130_NY, sink);

    expect(holds).toEqual([]);
    expect(sent.map(s => s.memberId)).toEqual(["member-1"]);
    // Without memberId the outbound queue cannot read the member's saved quiet window and
    // re-checks against the 21:00-09:00 default, deferring this digest until 09:00.
    expect(queued).toEqual([expect.objectContaining({ memberId: "member-1", to: r.to })]);
  });
});
