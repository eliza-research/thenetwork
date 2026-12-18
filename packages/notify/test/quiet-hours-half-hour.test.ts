// spec/quietHours.md, "A texted clock bound updates the saved window"; spec/notificationDelivery.md, "Requested updates are due at once"
import { describe, expect, test } from "vitest";
import { Notifier, parseSavedQuietHours, type Recipient } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

const NY = "America/New_York";
const AT_2115 = Date.UTC(2026, 9, 10, 1, 15);
const AT_2145 = Date.UTC(2026, 9, 10, 1, 45);
const AT_2045 = Date.UTC(2026, 9, 10, 0, 45);

function setup(quietHours: readonly [number, number]) {
  const store = new MemoryNotifyStore();
  const r: Recipient = {
    personId: "person-1", to: "+12125550199", timeZone: NY, quietHours,
    prefs: { channel: "imessage" }, proactiveAllowed: true,
  };
  const notifier = new Notifier(store, { get: id => (id === r.personId ? r : undefined) });
  return { notifier, r };
}

const requested = (personId: string) => ({
  personId, app: "friendship", eventType: "plan", subjectId: "dinner",
  urgency: "requested" as const, summary: "Dinner at 7 is confirmed.",
});

describe("notification planning reads the saved quiet window", () => {
  test("a requested update goes out at 21:15 when quiet hours start at 21:30", async () => {
    const { notifier, r } = setup([21.5, 9]);
    await notifier.add(requested(r.personId), AT_2115);
    const { sends, holds } = await notifier.plan(AT_2115);
    expect(holds).toEqual([]);
    expect(sends.map(s => s.itemIds.length)).toEqual([1]);
  });

  test("the same update waits at 21:45, inside the saved window", async () => {
    const { notifier, r } = setup([21.5, 9]);
    await notifier.add(requested(r.personId), AT_2145);
    const { sends, holds } = await notifier.plan(AT_2145);
    expect(sends).toEqual([]);
    expect(holds).toEqual([{ personId: r.personId, reason: "quiet_hours" }]);
  });

  test("planning waits at 20:45 when quiet hours start at 20:30", async () => {
    const { notifier, r } = setup([20.5, 9]);
    await notifier.add(requested(r.personId), AT_2045);
    const { sends, holds } = await notifier.plan(AT_2045);
    expect(sends).toEqual([]);
    expect(holds).toEqual([{ personId: r.personId, reason: "quiet_hours" }]);
  });

  test("a saved quarter-hour window is honored, not replaced by the default window", async () => {
    const { notifier, r } = setup([21.25, 9]);
    await notifier.add(requested(r.personId), AT_2115);
    const before = await notifier.plan(AT_2115);
    expect(before.holds).toEqual([]);
    expect(before.sends.map(s => s.itemIds.length)).toEqual([1]);

    const inside = setup([21.25, 9]);
    await inside.notifier.add(requested(inside.r.personId), AT_2145);
    const held = await inside.notifier.plan(AT_2145);
    expect(held.sends).toEqual([]);
    expect(held.holds).toEqual([{ personId: inside.r.personId, reason: "quiet_hours" }]);
  });

  test("the saved-preferences parser keeps minute precision and drops other values", () => {
    expect(parseSavedQuietHours([21.5, 9])).toEqual([21.5, 9]);
    expect(parseSavedQuietHours([21.25, 9])).toEqual([21.25, 9]);
    expect(parseSavedQuietHours([20.25, 10.75])).toEqual([20.25, 10.75]);
    expect(parseSavedQuietHours([21.251, 9])).toBeUndefined();
    expect(parseSavedQuietHours(["21", 9])).toBeUndefined();
    expect(parseSavedQuietHours([24, 9])).toBeUndefined();
  });
});
