import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-store-revoke-unknown-grant-tokens", () => {
  test("mcp-store-revoke-unknown-grant-tokens", async () => {
    const store = new MemoryOAuthStore(); store.tokens.set("h1", { hash: "h1", kind: "access", grantId: "ghost", revokedAt: null } as never); expect(await store.revokeGrant("ghost", 10)).toBe(false); expect(store.tokens.get("h1")?.revokedAt).toBeNull();
    const store2 = new MemoryOAuthStore(); store2.grants.set("g1", { id: "g1", revokedAt: null, expiresAt: 100000 } as never); store2.tokens.set("h1", { hash: "h1", kind: "access", grantId: "g1", revokedAt: null } as never); expect(await store2.revokeGrant("g1", 10)).toBe(true); expect(store2.tokens.get("h1")?.revokedAt).toBe(10); const store3 = new MemoryOAuthStore(); store3.grants.set("g1", { id: "g1", revokedAt: 5, expiresAt: 100000 } as never); store3.tokens.set("h1", { hash: "h1", kind: "access", grantId: "g1", revokedAt: null } as never); expect(await store3.revokeGrant("g1", 10)).toBe(false); expect(store3.tokens.get("h1")?.revokedAt).toBe(10);
  });
});
