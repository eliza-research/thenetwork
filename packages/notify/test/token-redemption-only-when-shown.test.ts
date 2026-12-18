import { describe, expect, test } from "vitest";
import { Notifier, type Recipient } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

const NOW = Date.UTC(2026, 9, 10, 16, 0); // 12:00 America/New_York (outside quiet hours)
const TOKEN = "T-7F3K9Q";

/** One delivered item with a digest token pointing at it, on the in-memory store. */
async function setup() {
  const store = new MemoryNotifyStore();
  const r: Recipient = {
    personId: "person-1", to: "+12125550199", timeZone: "America/New_York",
    prefs: { channel: "imessage" }, proactiveAllowed: true,
  };
  const notifier = new Notifier(store, { get: id => (id === r.personId ? r : undefined) });
  const { item } = await store.addItem({
    personId: r.personId, app: "friends", eventType: "plan", subjectId: "coffee",
    urgency: "requested", summary: "Coffee tomorrow?",
  }, NOW);
  await store.recordDelivery({
    deliveryId: "delivery-1", personId: r.personId, itemIds: [item.id],
    target: "claude", countsTowardCap: false, sentAt: NOW,
  }, 2);
  await store.insertToken({
    token: TOKEN, personId: r.personId, itemIds: [item.id],
    issuedAt: NOW, expiresAt: NOW + 7 * 24 * 3600_000,
  });
  return { store, notifier, r, item };
}

describe("token redemption is recorded only when an update is shown", () => {
  test("a token read after the item was seen elsewhere shows nothing and records no acted outcome", async () => {
    const { store, notifier, r } = await setup();
    // The member reads the update on another surface first, without the token.
    expect(await notifier.readUpdates(r.personId, "imessage", NOW)).toHaveLength(1);

    expect(await notifier.readUpdates(r.personId, "claude", NOW, TOKEN)).toEqual([]);
    expect((await store.getToken(TOKEN))?.redeemedAt).toBeUndefined();
    expect((await store.getDelivery("delivery-1"))?.outcome).toBeUndefined();
    const claude = (await store.signals(r.personId)).find(s => s.surface === "claude");
    expect(claude?.acted ?? 0).toBe(0);
  });

  test("a token read whose items are all withheld records no acted outcome", async () => {
    const { store, notifier, r, item } = await setup();
    expect(await notifier.readUpdates(r.personId, "claude", NOW, TOKEN, {
      withheld: items => items.filter(i => i.id === item.id),
    })).toEqual([]);
    expect((await store.getToken(TOKEN))?.redeemedAt).toBeUndefined();
    expect((await store.getDelivery("delivery-1"))?.outcome).toBeUndefined();
  });

  test("a token read that shows the update still redeems and acts on the delivery", async () => {
    const { store, notifier, r } = await setup();
    const shown = await notifier.readUpdates(r.personId, "claude", NOW, TOKEN);
    expect(shown.map(i => i.summary)).toEqual(["Coffee tomorrow?"]);
    expect((await store.getToken(TOKEN))?.redeemedOn).toBe("claude");
    expect((await store.getDelivery("delivery-1"))?.outcome).toBe("acted");
    const claude = (await store.signals(r.personId)).find(s => s.surface === "claude");
    expect(claude?.acted).toBe(1);
  });
});
