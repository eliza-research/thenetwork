import { describe, expect, test } from "vitest";
import { createHash } from "node:crypto";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";
import { buttonPageLink } from "../src/links.ts";

describe("notify-handoff-trailing-newline", () => {
  test("notify-handoff-trailing-newline", async () => {
    { const store = new MemoryNotifyStore(); const url = buttonPageLink("T-7F3K9Q"); const text = `You have a new update from The Network. Open it here.\n${url}`; await store.recordDelivery({ deliveryId: "ntf_x", personId: "p1", itemIds: [], target: "claude", countsTowardCap: true, sentAt: 1000, assistantLink: { app: "ntwrk", assistants: ["claude"], expiresAt: 9999999999999, bodyHash: createHash("sha256").update(text).digest("hex") } }, 2); const notifier = new Notifier(store, { get: () => undefined }); await expect(notifier.queuedDigestHandoffUrl("ntf_x", `${text}\n`)).resolves.toBe(url); }
    { const notifier2 = new Notifier(new MemoryNotifyStore(), { get: () => undefined }); await expect(notifier2.queuedDigestHandoffUrl("ntf_missing", "a\nb\n")).resolves.toBeUndefined(); }
  });
});
