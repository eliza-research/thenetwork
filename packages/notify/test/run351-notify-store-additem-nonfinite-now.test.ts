import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-store-additem-nonfinite-now", () => {
  test("notify-store-additem-nonfinite-now", async () => {
    { const store = new MemoryNotifyStore(); await expect(store.addItem({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, Number.NaN)).rejects.toThrow(/finite/); await expect(store.unseen("p1", 2000)).resolves.toEqual([]); }
    { const store2 = new MemoryNotifyStore(); await store2.addItem({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, 1000); await expect(store2.unseen("p1", 2000)).resolves.toHaveLength(1); }
  });
});
