import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-marktokenredeemed-surface", () => {
  test("notify-marktokenredeemed-surface", async () => {
    const store = new MemoryNotifyStore(); await store.insertToken({ token: "T-7F3K9Q", personId: "p1", itemIds: [], issuedAt: 0, expiresAt: 100000 });
    await store.markTokenRedeemed("T-7F3K9Q", "bogus" as never, 1000); expect((await store.getToken("T-7F3K9Q"))?.redeemedAt).toBeUndefined();
    await store.markTokenRedeemed("T-7F3K9Q", "claude", 2000); expect((await store.getToken("T-7F3K9Q"))?.redeemedOn).toBe("claude");
  });
});
