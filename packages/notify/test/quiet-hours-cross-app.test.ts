// spec/quietHours.md, "A quiet window includes its start and excludes its end"
import { describe, expect, test } from "vitest";
import { Notifier, type Recipient } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

// 2026-10-10T02:30Z is 22:30 in New York and 19:30 in San Francisco.
const AT_2230_NY = Date.UTC(2026, 9, 10, 2, 30);
// 2026-10-10T16:00Z is 12:00 in New York and 09:00 in San Francisco.
const AT_NOON_NY = Date.UTC(2026, 9, 10, 16, 0);

function setup(quietWindows: Recipient["quietWindows"]) {
  const store = new MemoryNotifyStore();
  const r: Recipient = {
    personId: "person-1", to: "+12125550199", timeZone: "America/New_York",
    // The first membership has quiet hours off.
    quietHours: [0, 0], quietWindows,
    prefs: { channel: "imessage" }, proactiveAllowed: true,
  };
  const notifier = new Notifier(store, { get: id => (id === r.personId ? r : undefined) });
  return { notifier, r };
}

const requested = (personId: string) => ({
  personId, app: "friends", eventType: "plan", subjectId: "dinner",
  urgency: "requested" as const, summary: "Dinner at 7 is confirmed.",
});

describe("notification planning reads quiet windows from every app membership", () => {
  test("a digest waits inside another membership's quiet window, in that membership's zone", async () => {
    // The other membership is quiet 19:00-09:00 San Francisco time; 19:30 there is inside it,
    // even though the first membership's quiet hours are off.
    const { notifier, r } = setup([{ timeZone: "America/Los_Angeles", quietHours: [19, 9] }]);
    await notifier.add(requested(r.personId), AT_2230_NY);
    const { sends, holds } = await notifier.plan(AT_2230_NY);
    expect(sends).toEqual([]);
    expect(holds).toEqual([{ personId: r.personId, reason: "quiet_hours" }]);
  });

  test("the same digest goes out once every membership's window has opened", async () => {
    const { notifier, r } = setup([{ timeZone: "America/Los_Angeles", quietHours: [19, 9] }]);
    await notifier.add(requested(r.personId), AT_NOON_NY);
    const { sends, holds } = await notifier.plan(AT_NOON_NY);
    expect(holds).toEqual([]);
    expect(sends.map(s => s.itemIds.length)).toEqual([1]);
  });

  test("another membership with quiet hours off does not hold the digest", async () => {
    const { notifier, r } = setup([{ timeZone: "America/Los_Angeles", quietHours: [0, 0] }]);
    await notifier.add(requested(r.personId), AT_2230_NY);
    const { sends, holds } = await notifier.plan(AT_2230_NY);
    expect(holds).toEqual([]);
    expect(sends.map(s => s.itemIds.length)).toEqual([1]);
  });
});
