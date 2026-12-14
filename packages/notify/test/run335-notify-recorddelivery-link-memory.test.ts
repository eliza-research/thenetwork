import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-recorddelivery-link-memory", () => {
  test("notify-recorddelivery-link-memory", async () => {
    const store = new MemoryNotifyStore(); await expect(store.recordDelivery({ deliveryId: "d1", personId: "p1", itemIds: [], target: "claude", countsTowardCap: false, sentAt: 1000, assistantLink: { app: "friends", assistants: ["bogus"], expiresAt: 2000, bodyHash: "x" } } as never, 2)).rejects.toThrow(/assistant link/);
    await expect(store.recordDelivery({ deliveryId: "d2", personId: "p1", itemIds: [], target: "claude", countsTowardCap: false, sentAt: 1000, assistantLink: { app: "friends", assistants: ["claude"], expiresAt: 2000, bodyHash: "a".repeat(64) } }, 2)).resolves.toBe(true);
  });
});
