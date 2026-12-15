import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-store-peoplewithpending-padded-person", () => {
  test("notify-store-peoplewithpending-padded-person", async () => {
    const store = new MemoryNotifyStore(); await store.addItem({ personId: " p1 ", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, 1000); await expect(store.peopleWithPending(2000)).resolves.toEqual(["p1"]);
    await store.addItem({ personId: "p2", app: "ntwrk", eventType: "update", subjectId: "s2", urgency: "normal" as const, summary: "hi" }, 1000); await expect(store.peopleWithPending(2000)).resolves.toEqual(["p1", "p2"]);
    const store2 = new MemoryNotifyStore(); await store2.addItem({ personId: " p9 ", app: "ntwrk", eventType: "update", subjectId: "s9", urgency: "normal" as const, summary: "hi" }, 1000); await expect(store2.unseen("p9", 2000)).resolves.toHaveLength(1); await expect(store2.markSeen("p9", "web", 3000)).resolves.toHaveLength(1);
  });
});
