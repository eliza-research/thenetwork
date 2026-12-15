import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-store-act-lastused-backwards", () => {
  test("notify-store-act-lastused-backwards", async () => {
    { const store = new MemoryNotifyStore(); await store.touch("p1", "claude", 5000); const r = await store.addItem({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, 1000); await store.recordDelivery({ deliveryId: "d1", personId: "p1", itemIds: [r.item.id], target: "claude", countsTowardCap: false, sentAt: 2000 }, 2); await store.actOnDelivery("d1", "claude", 4000); const sig = (await store.signals("p1")).find(s => s.surface === "claude"); expect(sig?.lastUsedAt).toBe(5000); expect(sig?.acted).toBe(1); }
    { const store2 = new MemoryNotifyStore(); await store2.touch("p1", "claude", 5000); expect((await store2.signals("p1"))[0]?.lastUsedAt).toBe(5000); }
  });
});
