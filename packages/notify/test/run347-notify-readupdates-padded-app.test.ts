import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-readupdates-padded-app", () => {
  test("notify-readupdates-padded-app", async () => {
    { const store = new MemoryNotifyStore(); await store.addItem({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, 1000); const notifier = new Notifier(store, { get: () => undefined }); await expect(notifier.readUpdates("p1", "claude", 2000, undefined, { app: " ntwrk " })).resolves.toHaveLength(1); }
    { const store2 = new MemoryNotifyStore(); await store2.addItem({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, 1000); const notifier2 = new Notifier(store2, { get: () => undefined }); await expect(notifier2.readUpdates("p1", "claude", 2000, undefined, { app: "other" })).resolves.toEqual([]); }
    { const store3 = new MemoryNotifyStore(); const { item } = await store3.addItem({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, 1000); await store3.insertToken({ token: "TOK123", personId: "p1", itemIds: [item.id], issuedAt: 1000, expiresAt: 999999 }); const notifier3 = new Notifier(store3, { get: () => undefined }); await expect(notifier3.readUpdates("p1", "claude", 2000, "TOK123", { app: " ntwrk " })).resolves.toHaveLength(1); await expect(store3.getToken("TOK123")).resolves.toMatchObject({ redeemedAt: 2000 }); }
  });
});
