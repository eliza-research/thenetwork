import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-markseen-padded-ids", () => {
  test("notify-markseen-padded-ids", async () => {
    { const store = new MemoryNotifyStore(); const added = await store.addItem({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, 1000); await expect(store.markSeen("p1", "claude", 2000, [` ${added.item.id} `])).resolves.toEqual([added.item.id]); }
    { const store2 = new MemoryNotifyStore(); await store2.addItem({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, 1000); await expect(store2.markSeen("p1", "claude", 2000, [" inb_missing "])).resolves.toEqual([]); }
  });
});
