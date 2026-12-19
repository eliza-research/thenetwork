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
      personId: r.personId, app: "friendship", eventType: "plan", subjectId: "coffee",
      urgency: "normal", summary: "Coffee tomorrow?",
    }, NOW - 5 * 3600_000);

    const { sends, holds } = await notifier.plan(NOW);
    expect(sends).toEqual([]);
    expect(holds).toEqual([{ personId: r.personId, reason: "weekly_cap" }]);
    expect(holds[0]?.until).toBeUndefined();
  });

  test("a future-dated delivery does not spend this week's cap", async () => {
    const store = new MemoryNotifyStore();
    const r = makeRecipient();
    const notifier = new Notifier(store, { get: id => (id === r.personId ? r : undefined) });
    for (const n of [1, 2])
      await store.recordDelivery({ deliveryId: `future-${n}`, personId: r.personId, itemIds: [], target: "imessage", countsTowardCap: true, sentAt: NOW + n * 3600_000 }, 2);
    await notifier.add({ personId: r.personId, app: "friendship", eventType: "plan", subjectId: "coffee", urgency: "normal", summary: "Dinner at 7." }, NOW - 5 * 3600_000);

    const { sends, holds } = await notifier.plan(NOW);
    expect(holds).toEqual([]);
    expect(sends.map(s => s.personId)).toEqual([r.personId]);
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

  test("one person's directory error holds only that person, later people still plan", async () => {
    const store = new MemoryNotifyStore();
    const good = makeRecipient({ personId: "b-good" });
    const notifier = new Notifier(store, {
      get: id => { if (id === "a-bad") throw new Error("directory boom"); return id === good.personId ? good : undefined; },
    });
    for (const personId of ["a-bad", good.personId])
      await notifier.add({ personId, app: "friendship", eventType: "plan", subjectId: personId, urgency: "requested", summary: "Dinner at 7." }, NOW);

    const { sends, holds } = await notifier.plan(NOW);
    expect(sends.map(s => s.personId)).toEqual([good.personId]);
    expect(holds).toEqual([{ personId: "a-bad", reason: "error" }]);
  });

  test("one person's enqueue error holds only that person, later people still dispatch", async () => {
    const store = new MemoryNotifyStore();
    const bad = makeRecipient({ personId: "a-bad", to: "+12125550101" });
    const good = makeRecipient({ personId: "b-good", to: "+12125550102" });
    const people = new Map([[bad.personId, bad], [good.personId, good]]);
    const notifier = new Notifier(store, { get: id => people.get(id) });
    for (const personId of [bad.personId, good.personId])
      await notifier.add({ personId, app: "friendship", eventType: "plan", subjectId: personId, urgency: "requested", summary: "Dinner at 7." }, NOW);

    const enqueued: string[] = [];
    const { sent, holds } = await notifier.dispatch(NOW, {
      enqueue: input => { if (input.to === bad.to) throw new Error("enqueue boom"); enqueued.push(input.to); },
    });
    expect(sent.map(s => s.personId)).toEqual([good.personId]);
    expect(enqueued).toEqual([good.to]);
    expect(holds).toEqual([{ personId: bad.personId, reason: "error" }]);
  });
});
