import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-store-actondelivery-padded-id", () => {
  test("notify-store-actondelivery-padded-id", async () => {
    { const store = new MemoryNotifyStore(); await store.recordDelivery({ deliveryId: "ext_1", personId: "p1", itemIds: [], target: "sms", countsTowardCap: true, sentAt: 5000 }, 2); await expect(store.actOnDelivery(" ext_1 ", "sms", 6000)).resolves.toBe(true); }
    { await expect(store.actOnDelivery("ext_1", "sms", 7000)).resolves.toBe(false); await expect(store.actOnDelivery("nope", "sms", 7000)).resolves.toBe(false); }
  });
});
