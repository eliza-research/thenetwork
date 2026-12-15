import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";
import { buttonPageLink } from "../src/links.ts";
import { createHash } from "node:crypto";

describe("notify-handoff-empty-assistants", () => {
  test("notify-handoff-empty-assistants", async () => {
    { const store = new MemoryNotifyStore(); const item = (await store.addItem({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, 1000)).item; const text = "You have a new update from The Network. Open it here.\n" + buttonPageLink("T-7F3K9Q"); const bodyHash = createHash("sha256").update(text).digest("hex"); await store.recordDelivery({ deliveryId: "d1", personId: "p1", itemIds: [item.id], target: "claude", countsTowardCap: false, sentAt: 1000, assistantLink: { app: "ntwrk", assistants: [], expiresAt: 9999999999999, bodyHash } }, 2); const notifier = new Notifier(store, { get: () => undefined }); await expect(notifier.queuedDigestHandoffUrl("d1", text)).resolves.toBeUndefined(); }
    { const store = new MemoryNotifyStore(); const item = (await store.addItem({ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, 1000)).item; const text = "You have a new update from The Network. Open it here.\n" + buttonPageLink("T-7F3K9Q"); const bodyHash = createHash("sha256").update(text).digest("hex"); await store.recordDelivery({ deliveryId: "d1", personId: "p1", itemIds: [item.id], target: "claude", countsTowardCap: false, sentAt: 1000, assistantLink: { app: "ntwrk", assistants: ["claude"], expiresAt: 9999999999999, bodyHash } }, 2); const notifier = new Notifier(store, { get: () => undefined }); await expect(notifier.queuedDigestHandoffUrl("d1", text)).resolves.toBe(buttonPageLink("T-7F3K9Q")); }
  });
});
