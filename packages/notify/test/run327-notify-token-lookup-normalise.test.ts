import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-token-lookup-normalise", () => {
  test("notify-token-lookup-normalise", async () => {
    const store = new MemoryNotifyStore(); await store.insertToken({ token: "T-234567", personId: "p1", itemIds: ["inb_1"], issuedAt: 0, expiresAt: 10000 });
    expect((await store.getToken(" t-234567 "))?.token).toBe("T-234567");
    await store.markTokenRedeemed("t-234567", "claude", 2000); expect((await store.getToken("T-234567"))?.redeemedAt).toBe(2000);
    expect(await store.getToken("T-999999")).toBeUndefined();
  });
});
