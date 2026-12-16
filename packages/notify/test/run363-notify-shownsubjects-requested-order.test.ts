import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-shownsubjects-requested-order", () => {
  test("notify-shownsubjects-requested-order", async () => {
    const store = new MemoryNotifyStore(); const notifier = new Notifier(store, { get: () => undefined }); const first = await store.addItem({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, 1000); const second = await store.addItem({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s2", urgency: "normal" as const, summary: "hi" }, 1000); await expect(notifier.shownSubjects("p1", "web", ["s2", "s1"], 2000)).resolves.toEqual([second.item.id, first.item.id]);
    await expect(notifier.shownSubjects("p1", "web", ["s1"], 3000)).resolves.toEqual([]);
  });
});
