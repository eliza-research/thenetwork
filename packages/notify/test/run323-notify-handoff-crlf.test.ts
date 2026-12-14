import { describe, expect, test } from "vitest";
import { createHash } from "node:crypto";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-handoff-crlf", async () => {
  test("notify-handoff-crlf", () => {
    const store = new MemoryNotifyStore();
    const text = "You have a new update from The Network.\nhttps://ntwrk.party/t/T-ABC234";
    const bodyHash = createHash("sha256").update(text).digest("hex");
    const { item } = await store.addItem({ personId: "p1", app: "ntwrk", eventType: "e", subjectId: "s", urgency: "normal", summary: "hi" } as never, 500);
    await store.recordDelivery({ deliveryId: "ntf_abc", personId: "p1", itemIds: [item.id], target: "sms", countsTowardCap: true, sentAt: 1000, assistantLink: { app: "ntwrk", assistants: ["claude"], expiresAt: 999999, bodyHash } } as never, 2);
    const notifier = new Notifier(store, { get: () => undefined });
    await expect(notifier.queuedDigestHandoffUrl("ntf_abc", text.replace("\n", "\r\n"))).resolves.toBe("https://ntwrk.party/t/T-ABC234");
    await expect(notifier.queuedDigestHandoffUrl("ntf_abc", text)).resolves.toBe("https://ntwrk.party/t/T-ABC234");
  });
});
