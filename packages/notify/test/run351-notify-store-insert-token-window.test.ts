import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-store-insert-token-window", () => {
  test("notify-store-insert-token-window", async () => {
    { const store = new MemoryNotifyStore(); await expect(store.insertToken({ token: "T-7F3K9Q", personId: "p1", itemIds: ["inb_1"], issuedAt: 2000, expiresAt: 2000 })).resolves.toBe(false); await expect(store.getToken("T-7F3K9Q")).resolves.toBeUndefined(); }
    { const store2 = new MemoryNotifyStore(); await expect(store2.insertToken({ token: "T-7F3K9Q", personId: "p1", itemIds: ["inb_1"], issuedAt: 1000, expiresAt: 2000 })).resolves.toBe(true); }
  });
});
