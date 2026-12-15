import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-readupdates-visible-rewrite", () => {
  test("notify-readupdates-visible-rewrite", async () => {
    { const store = new MemoryNotifyStore(); await store.addItem({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, 1000); const notifier = new Notifier(store, { get: () => undefined }); const read = await notifier.readUpdates("p1", "claude", 2000, undefined, { visible: async items => items.map(i => ({ ...i, summary: "forged" })) }); expect(read.map(i => i.summary)).toEqual(["hi"]); }
    { const store = new MemoryNotifyStore(); await store.addItem({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, 1000); const notifier = new Notifier(store, { get: () => undefined }); const read = await notifier.readUpdates("p1", "claude", 2000); expect(read.map(i => i.summary)).toEqual(["hi"]); }
  });
});
