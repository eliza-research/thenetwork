import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts"; import { MemoryNotifyStore } from "../src/store.ts"; import { buttonPageLink } from "../src/links.ts";

describe("notify-handoff-expired-link", () => {
  test("notify-handoff-expired-link", () => {
    const { createHash } = await import("node:crypto");
    const store = new MemoryNotifyStore(); const notifier = new Notifier(store, { get: () => undefined });
    const text = `You have a new update from The Network.\n${buttonPageLink("T-7F3K9Q")}`;
    const bodyHash = createHash("sha256").update(text).digest("hex");
    const rec = (id: string, expiresAt: number) => ({ deliveryId: id, personId: "p1", itemIds: [], target: "claude", countsTowardCap: false, sentAt: 1000, assistantLink: { app: "ntwrk", assistants: ["claude"], expiresAt, bodyHash } }) as never;
    await store.recordDelivery(rec("ext_old", Date.now() - 1000), 2);
    await expect(notifier.queuedDigestHandoffUrl("ext_old", text)).resolves.toBeUndefined();
    await store.recordDelivery(rec("ext_new", Date.now() + 60_000), 2);
    await expect(notifier.queuedDigestHandoffUrl("ext_new", text)).resolves.toBe(buttonPageLink("T-7F3K9Q"));
  });
});
