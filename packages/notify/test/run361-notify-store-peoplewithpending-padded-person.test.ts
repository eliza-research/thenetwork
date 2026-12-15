import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-store-peoplewithpending-padded-person", () => {
  test("notify-store-peoplewithpending-padded-person", async () => {
    { const store = new MemoryNotifyStore(); await store.addItem({ personId: " p1 ", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, 1000); await expect(store.peopleWithPending(2000)).resolves.toEqual(["p1"]); }
    { await store.addItem({ personId: "p2", app: "ntwrk", eventType: "update", subjectId: "s2", urgency: "normal" as const, summary: "hi" }, 1000); await expect(store.peopleWithPending(2000)).resolves.toEqual(["p1", "p2"]); }
  });
});
