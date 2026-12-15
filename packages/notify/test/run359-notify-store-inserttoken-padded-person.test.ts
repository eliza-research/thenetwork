import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-store-inserttoken-padded-person", () => {
  test("notify-store-inserttoken-padded-person", async () => {
    { const store = new MemoryNotifyStore(); await expect(store.insertToken({ token: "T-ABC234", personId: " p1 ", itemIds: [], issuedAt: 0, expiresAt: 9999 })).resolves.toBe(true); expect((await store.getToken("T-ABC234"))?.personId).toBe("p1"); }
    { await expect(store.insertToken({ token: "T-ABC234", personId: "p1", itemIds: [], issuedAt: 0, expiresAt: 9999 })).resolves.toBe(false); }
  });
});
