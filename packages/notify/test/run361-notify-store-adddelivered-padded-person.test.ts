import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-store-adddelivered-padded-person", () => {
  test("notify-store-adddelivered-padded-person", async () => {
    { const store = new MemoryNotifyStore(); const r = await store.addDelivered({ personId: " p1 ", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, { deliveryId: "ext_1", target: "sms", countsTowardCap: true, sentAt: 5000 }); expect(r.item.personId).toBe("p1"); await expect(store.pendingDeliveries("p1")).resolves.toHaveLength(1); }
    { await expect(store.unseen("p2", 6000)).resolves.toEqual([]); }
  });
});
