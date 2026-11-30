import { describe, expect, test } from "vitest";
import { Notifier, type Recipient } from "../src/scheduler.ts";
import { MemoryNotifyStore, WEEK_MS } from "../src/store.ts";

const NY = "America/New_York";
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const BASE = Date.UTC(2026, 9, 10, 18, 0);

function makeNotifier(weeklyCap: number) {
  const store = new MemoryNotifyStore();
  const r: Recipient = {
    personId: "person-cap",
    to: "+12125550177",
    timeZone: NY,
    prefs: { channel: "imessage" },
    proactiveAllowed: true,
  };
  const notifier = new Notifier(store, { get: id => (id === r.personId ? r : undefined) }, { weeklyCap });
  return { notifier, r };
}

describe("Notifier weekly_cap hold until calculation", () => {
  test("computes hold.until as the timestamp when recent cap sends actually drop below weeklyCap", async () => {
    const { notifier, r } = makeNotifier(2);
    const t1 = BASE;
    const t2 = BASE + DAY_MS;
    const t3 = BASE + 2 * DAY_MS;
    await notifier.recordSent(
      { personId: r.personId, app: "friends", eventType: "intro", subjectId: "s1", urgency: "normal", summary: "Intro 1" },
      { deliveryId: "net_1", channel: "imessage", countsTowardCap: true, sentAt: t1 },
    );
    await notifier.recordSent(
      { personId: r.personId, app: "friends", eventType: "intro", subjectId: "s2", urgency: "normal", summary: "Intro 2" },
      { deliveryId: "net_2", channel: "imessage", countsTowardCap: true, sentAt: t2 },
    );
    await notifier.recordSent(
      { personId: r.personId, app: "friends", eventType: "intro", subjectId: "s3", urgency: "normal", summary: "Intro 3" },
      { deliveryId: "net_3", channel: "imessage", countsTowardCap: true, sentAt: t3 },
    );

    const addedAt = BASE + 2 * DAY_MS + HOUR_MS;
    await notifier.add(
      { personId: r.personId, app: "friends", eventType: "intro", subjectId: "s4", urgency: "urgent", summary: "New intro waiting." },
      addedAt,
    );

    const checkAt = addedAt + HOUR_MS;
    const first = await notifier.plan(checkAt);
    expect(first.sends).toEqual([]);
    expect(first.holds).toHaveLength(1);
    expect(first.holds[0]!.reason).toBe("weekly_cap");
    expect(first.holds[0]!.until).toBe(t2 + WEEK_MS);

    const atRelease = await notifier.plan(first.holds[0]!.until!);
    expect(atRelease.holds).toEqual([]);
    expect(atRelease.sends).toHaveLength(1);
  });

  test("omits until instead of emitting Infinity when weeklyCap is 0 with no recent sends", async () => {
    const { notifier, r } = makeNotifier(0);
    await notifier.add(
      { personId: r.personId, app: "friends", eventType: "intro", subjectId: "s1", urgency: "urgent", summary: "Digest item." },
      BASE,
    );
    const res = await notifier.plan(BASE + HOUR_MS);
    expect(res.sends).toEqual([]);
    expect(res.holds).toEqual([{ personId: r.personId, reason: "weekly_cap" }]);
  });
});
