import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-store-markseen-order", () => {
  test("notify-store-markseen-order", async () => {
    { const store = new MemoryNotifyStore(); const first = await store.addItem({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, 1000); const second = await store.addItem({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s2", urgency: "normal" as const, summary: "hi" }, 1000); await expect(store.markSeen("p1", "web", 2000, [second.item.id, first.item.id])).resolves.toEqual([second.item.id, first.item.id]); }
    { await expect(store.markSeen("p1", "web", 3000)).resolves.toEqual([]); }
  });
});
