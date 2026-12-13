import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";
describe("notify store cap counts", () => {
  test("a NaN since counts all cap sends and repeated ids return once", async () => {
    const store = new MemoryNotifyStore();
    const { item } = await store.addItem({
      personId: "p1", app: "friends", eventType: "plan", subjectId: "s1",
      urgency: "normal", summary: "Dinner",
    }, 1000);
    await store.recordDelivery({ deliveryId: "ext-1", personId: "p1", itemIds: [item.id],
      target: "sms", countsTowardCap: true, sentAt: 2000 }, 2);
    expect(await store.capSendsSince("p1", Number.NaN)).toEqual([2000]);
    expect(await store.getItems([item.id, item.id])).toHaveLength(1);
  });
});
