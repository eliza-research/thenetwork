import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-revoke-expired-grant", () => {
  test("mcp-revoke-expired-grant", async () => {
    const store = new MemoryOAuthStore(); store.grants.set("g1", { id: "g1", expiresAt: 500, revokedAt: null } as never); store.tokens.set("t1", { hash: "t1", grantId: "g1", revokedAt: null } as never); await expect(store.revokeGrant("g1", 1000)).resolves.toBe(false); expect(store.tokens.get("t1")?.revokedAt).toBeNull();
    store.grants.set("g2", { id: "g2", expiresAt: 9999, revokedAt: null } as never); await expect(store.revokeGrant("g2", 1000)).resolves.toBe(true);
  });
});
