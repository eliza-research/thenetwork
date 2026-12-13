import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

async function recorded() {
  const store = new MemoryNotifyStore();
  await store.addItem({
    itemId: "item-1",
    personId: "person-1",
    appId: "app-1",
    kind: "match",
    title: "Title",
    body: "Body",
    link: "https://example.com",
    importance: 5,
    createdAt: new Date("2026-12-13T00:00:00Z"),
    expiresAt: new Date("2026-12-20T00:00:00Z"),
  } as never, new Date("2026-12-13T00:00:00Z"));
  const ok = await store.recordDelivery({
    deliveryId: "delivery-1",
    personId: "person-1",
    channel: "email",
    destination: "a@example.com",
    itemIds: ["item-1"],
    brief: "Brief",
    sentAt: new Date("2026-12-13T01:00:00Z"),
  } as never, 5);
  expect(ok).toBe(true);
  return store;
}

describe("rollbackDelivery", () => {
  test("drops the delivery and un-notifies its items", async () => {
    const store = await recorded();
    expect(await store.rollbackDelivery("delivery-1")).toBe(true);
    expect(await store.getDelivery("delivery-1")).toBeUndefined();
    const items = await store.unseen("person-1", new Date("2026-12-13T02:00:00Z"));
    expect(items[0]?.notifiedAt).toBeUndefined();
    expect(items[0]?.deliveryId).toBeUndefined();
  });

  test("refuses an unknown delivery", async () => {
    const store = await recorded();
    expect(await store.rollbackDelivery("nope")).toBe(false);
    expect(await store.getDelivery("delivery-1")).toBeDefined();
  });
});
