import { describe, expect, test } from "vitest";
import { Notifier, type Recipient } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

const NOW = Date.UTC(2026, 9, 10, 16, 0); // 12:00 America/New_York (outside quiet hours)

function makeRecipient(overrides: Partial<Recipient> = {}): Recipient {
  return {
    personId: "person-1",
    to: "+12125550199",
    timeZone: "America/New_York",
    prefs: { channel: "imessage" },
    proactiveAllowed: true,
    ...overrides,
  };
}

describe("Notifier.plan hold invariants", () => {
  test("weeklyCap=0 holds proactive digests without emitting non-finite until: Infinity", async () => {
    const store = new MemoryNotifyStore();
    const r = makeRecipient();
    const notifier = new Notifier(store, { get: id => (id === r.personId ? r : undefined) }, { weeklyCap: 0 });
    await notifier.add({
      personId: r.personId, app: "friends", eventType: "plan", subjectId: "coffee",
      urgency: "normal", summary: "Coffee tomorrow?",
    }, NOW - 5 * 3600_000);

    const { sends, holds } = await notifier.plan(NOW);
    expect(sends).toEqual([]);
    expect(holds).toEqual([{ personId: r.personId, reason: "weekly_cap" }]);
    expect(holds[0]?.until).toBeUndefined();
  });

  test("skips a person whose pending items disappeared between peopleWithPending and unseen", async () => {
    const store = new MemoryNotifyStore();
    const r = makeRecipient();
    const racingStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      peopleWithPending: async () => [r.personId],
      unseen: async () => [],
    });
    const notifier = new Notifier(racingStore, { get: id => (id === r.personId ? r : undefined) });

    const { sends, holds } = await notifier.plan(NOW);
    expect(sends).toEqual([]);
    expect(holds).toEqual([]);
  });

  test("does not emit proactive_off when zero unnotified items remain", async () => {
    const store = new MemoryNotifyStore();
    const r = makeRecipient({ proactiveAllowed: false });
    const racingStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      peopleWithPending: async () => [r.personId],
      unseen: async () => [],
    });
    const notifier = new Notifier(racingStore, { get: id => (id === r.personId ? r : undefined) });

    const { sends, holds } = await notifier.plan(NOW);
    expect(sends).toEqual([]);
    expect(holds).toEqual([]);
  });
});
