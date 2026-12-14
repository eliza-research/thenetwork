import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

const T0 = Date.UTC(2026, 9, 8, 16);
const input = (subjectId: string) => ({
  personId: "p1", app: "friends", eventType: "plan", subjectId,
  urgency: "normal" as const, summary: "An update.",
});

describe("MemoryNotifyStore repeated delivery items", () => {
  test("the same item twice in a digest delivery records once", async () => {
    const store = new MemoryNotifyStore();
    const item = (await store.addItem(input("a"), T0)).item;
    const delivery = {
      deliveryId: "ntf_a", personId: "p1", itemIds: [item.id, item.id],
      target: "imessage" as const, countsTowardCap: true, sentAt: T0 + 100,
    };
    expect(await store.recordDelivery(delivery, 2)).toBe(true);
    expect((await store.getDelivery("ntf_a"))!.itemIds).toEqual([item.id]);
    expect((await store.getItems([item.id]))[0]).toMatchObject({ notifiedAt: T0 + 100, deliveryId: "ntf_a" });
    expect(await store.recordDelivery(delivery, 2)).toBe(false);
  });

  test("distinct items in one delivery still record together", async () => {
    const store = new MemoryNotifyStore();
    const a = (await store.addItem(input("a"), T0)).item;
    const b = (await store.addItem(input("b"), T0)).item;
    expect(await store.recordDelivery({
      deliveryId: "ntf_ab", personId: "p1", itemIds: [a.id, b.id, a.id],
      target: "imessage", countsTowardCap: false, sentAt: T0 + 100,
    }, 2)).toBe(true);
    expect((await store.getDelivery("ntf_ab"))!.itemIds).toEqual([a.id, b.id]);
  });
});
