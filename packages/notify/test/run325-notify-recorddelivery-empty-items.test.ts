import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-recorddelivery-empty-items", () => {
  test("notify-recorddelivery-empty-items", async () => {
    const store = new MemoryNotifyStore();
    const empty = { deliveryId: "ext_empty", personId: "p1", itemIds: [], target: "imessage", countsTowardCap: true, sentAt: 1000 } as never;
    await expect(store.recordDelivery(empty, 2)).resolves.toBe(false);
    await expect(store.capSendsSince("p1", 0)).resolves.toEqual([]);
    await expect(store.getDelivery("ext_empty")).resolves.toBeUndefined();
  });
});
