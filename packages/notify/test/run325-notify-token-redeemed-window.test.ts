import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-token-redeemed-window", () => {
  test("notify-token-redeemed-window", async () => {
    const store = new MemoryNotifyStore();
    await store.insertToken({ token: "T-7F3K9Q", personId: "p1", itemIds: ["inb_1"], issuedAt: 1000, expiresAt: 2000 } as never);
    await store.markTokenRedeemed("T-7F3K9Q", "claude", 2000);
    expect((await store.getToken("T-7F3K9Q"))?.redeemedAt).toBeUndefined();
    await store.markTokenRedeemed("T-7F3K9Q", "claude", 1500);
    await expect(store.getToken("T-7F3K9Q")).resolves.toMatchObject({ redeemedAt: 1500, redeemedOn: "claude" });
  });
});
