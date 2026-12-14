import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-store-grantsfor-blank", () => {
  test("mcp-store-grantsfor-blank", async () => {
    const store = new MemoryOAuthStore(); await store.putGrant({ id: "g1", clientId: "c1", app: "ntwrk", phoneKey: "", personId: null, scopes: ["membership:read"], resource: "r", createdAt: 0, expiresAt: 10000, revokedAt: null });
    expect(await store.grantsFor(" ", "ntwrk", 0)).toEqual([]); expect(await store.grantsFor("", "ntwrk", 0)).toEqual([]);
    await store.putGrant({ id: "g2", clientId: "c1", app: "ntwrk", phoneKey: "key1", personId: null, scopes: ["membership:read"], resource: "r", createdAt: 0, expiresAt: 10000, revokedAt: null }); expect((await store.grantsFor("key1", "ntwrk", 0)).map(g => g.id)).toEqual(["g2"]);
  });
});
