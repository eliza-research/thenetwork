import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-capsends-nan-since", () => {
  test("notify-capsends-nan-since", async () => {
    const store = new MemoryNotifyStore();
    await store.recordDelivery({ deliveryId: "ext_1", personId: "p1", itemIds: [], target: "imessage", countsTowardCap: true, sentAt: 5000 } as never, 2);
    await expect(store.capSendsSince("p1", Number.NaN)).rejects.toThrow(RangeError);
    await expect(store.capSendsSince("p1", 0)).resolves.toEqual([5000]);
  });
});
