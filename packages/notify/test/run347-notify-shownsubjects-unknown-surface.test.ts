import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-shownsubjects-unknown-surface", () => {
  test("notify-shownsubjects-unknown-surface", async () => {
    { const store = new MemoryNotifyStore(); await store.addItem({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, 1000); const notifier = new Notifier(store, { get: () => undefined }); await expect(notifier.shownSubjects("p1", "bogus" as never, ["s1"], 2000)).resolves.toEqual([]); await expect(store.signals("p1")).resolves.toEqual([]); await expect(store.unseen("p1", 2000)).resolves.toHaveLength(1); }
    { const store2 = new MemoryNotifyStore(); const added = await store2.addItem({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, 1000); const notifier2 = new Notifier(store2, { get: () => undefined }); await expect(notifier2.shownSubjects("p1", "claude", ["s1"], 2000)).resolves.toEqual([added.item.id]); }
  });
});
