import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-unseen-padded-person", () => {
  test("notify-unseen-padded-person", async () => {
    { const store = new MemoryNotifyStore(); await store.addItem({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, 1000); await expect(store.unseen(" p1 ", 2000)).resolves.toHaveLength(1); }
    { const store2 = new MemoryNotifyStore(); await store2.addItem({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, 1000); await expect(store2.unseen("p2", 2000)).resolves.toEqual([]); }
    { const store3 = new MemoryNotifyStore(); await store3.addItem({ personId: " p1 ", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, 1000); await expect(store3.unseen("p1", 2000)).resolves.toHaveLength(1); await expect(store3.unseen(" p1 ", 2000)).resolves.toHaveLength(1); }
    { const store4 = new MemoryNotifyStore(); await store4.addItem({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, 1000); await expect(store4.unseen(" p1 ", 2000)).resolves.toHaveLength(1); await expect(store4.markSeen(" p1 ", "claude", 3000)).resolves.toHaveLength(1); await expect(store4.unseen("p1", 4000)).resolves.toEqual([]); }
  });
});
