import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-add-padded-fields", () => {
  test("notify-add-padded-fields", async () => {
    { const store = new MemoryNotifyStore(); const notifier = new Notifier(store, { get: () => undefined }); const added = await notifier.add({ personId: " p1 ", app: " ntwrk ", eventType: " update ", subjectId: " s1 ", urgency: "normal", summary: "hi" }, 1000); expect(added.item.personId).toBe("p1"); await expect(store.unseen("p1", 2000)).resolves.toHaveLength(1); }
    { const store2 = new MemoryNotifyStore(); const notifier2 = new Notifier(store2, { get: () => undefined }); await notifier2.add({ personId: " p1 ", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal", summary: "hi" }, 1000); const again = await notifier2.add({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, 2000); expect(again.created).toBe(false); }
  });
});
