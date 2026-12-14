import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-inserttoken-blank-item", () => {
  test("notify-inserttoken-blank-item", async () => {
    const store = new MemoryNotifyStore(); await expect(store.insertToken({ token: "T-7F3K9Q", personId: "p1", itemIds: ["inb_1", "  "], issuedAt: 1000, expiresAt: 2000 })).rejects.toThrow(/item ids/);
    await expect(store.insertToken({ token: "T-7F3K9Q", personId: "p1", itemIds: ["inb_1"], issuedAt: 1000, expiresAt: 2000 })).resolves.toBe(true);
  });
});
