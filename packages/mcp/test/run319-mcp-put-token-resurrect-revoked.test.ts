import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-put-token-resurrect-revoked", () => {
  test("mcp-put-token-resurrect-revoked", () => {
    const store = new MemoryOAuthStore(); const token = { hash: "h1", kind: "access", grantId: "g1", clientId: "c1", app: "ntwrk", resource: "r", scopes: [], createdAt: 1, expiresAt: 9999, revokedAt: null, rotatedAt: null } as never;
    await store.putToken(token); await store.revokeToken("h1", 2);
    await expect(store.putToken(token)).rejects.toThrow();
    expect((await store.getToken("h1"))?.revokedAt).toBe(2);
  });
});
