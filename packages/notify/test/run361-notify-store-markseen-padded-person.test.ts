import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-store-markseen-padded-person", () => {
  test("notify-store-markseen-padded-person", async () => {
    const store = new MemoryNotifyStore(); const added = await store.addItem({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, 1000); await expect(store.markSeen(" p1 ", "web", 2000)).resolves.toEqual([added.item.id]); await expect(store.unseen("p1", 3000)).resolves.toEqual([]);
    await expect(store.markSeen("p2", "web", 2000)).resolves.toEqual([]);
    const store2 = new MemoryNotifyStore(); await store2.addItem({ personId: " p9 ", app: "ntwrk", eventType: "update", subjectId: "s9", urgency: "normal" as const, summary: "hi" }, 1000); await expect(store2.unseen("p9", 2000)).resolves.toHaveLength(1); await expect(store2.markSeen("p9", "web", 3000)).resolves.toHaveLength(1);
  });
});
