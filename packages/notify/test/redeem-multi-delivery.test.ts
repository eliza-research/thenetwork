import { describe, expect, test } from "vitest";
import { Notifier, type Recipient } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

const NOW = Date.UTC(2026, 9, 10, 16, 0);

describe("token redemption across deliveries", () => {
  test("redeeming a token closes every delivery its items were notified under", async () => {
    const store = new MemoryNotifyStore();
    const r: Recipient = {
      personId: "person-1",
      to: "+12125550199",
      timeZone: "America/New_York",
      prefs: { channel: "imessage" },
      proactiveAllowed: true,
    };
    const notifier = new Notifier(store, { get: id => (id === r.personId ? r : undefined) });
    const add = (subjectId: string, summary: string) =>
      notifier.add({ personId: r.personId, app: "friends", eventType: "plan", subjectId, urgency: "requested", summary }, NOW);
    const first = (await add("pl1", "Dinner at 7 is confirmed.")).item;
    const second = (await add("pl2", "Dinner moved to 8.")).item;
    // The token was issued for both items, but they ended up notified under
    // two separate deliveries (a rebuilt digest, then a later one).
    for (const [deliveryId, item] of [["ntf_first", first], ["ntf_second", second]] as const) {
      expect(await store.recordDelivery({
        deliveryId, personId: r.personId, itemIds: [item.id], target: "claude",
        countsTowardCap: false, sentAt: NOW,
      }, 2)).toBe(true);
    }
    await store.insertToken({
      token: "T-ABCDEF", personId: r.personId, itemIds: [first.id, second.id],
      issuedAt: NOW, expiresAt: NOW + 60_000,
    });

    const items = await notifier.readUpdates(r.personId, "claude", NOW + 1_000, "T-ABCDEF");
    expect(items.map(i => i.id)).toEqual([first.id, second.id]);
    expect((await store.getDelivery("ntf_first"))?.outcome).toBe("acted");
    expect((await store.getDelivery("ntf_second"))?.outcome).toBe("acted");
  });
});
