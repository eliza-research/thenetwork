import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-shownsubjects-padded-person", () => {
  test("notify-shownsubjects-padded-person", async () => {
    { const store = new MemoryNotifyStore(); const notifier = new Notifier(store, { get: async () => undefined }); const added = await store.addItem({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, 1000); await expect(notifier.shownSubjects(" p1 ", "web", ["s1"], 2000)).resolves.toEqual([added.item.id]); }
    { await expect(notifier.shownSubjects("p2", "web", ["s1"], 2000)).resolves.toEqual([]); }
  });
});
