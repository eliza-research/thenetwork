import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-put-token-overwrite", () => {
  test("mcp-put-token-overwrite", async () => {
    const store = new MemoryOAuthStore(); const token = { hash: "h1", kind: "access", grantId: "g1", clientId: "c1", app: "ntwrk", resource: "https://example.com", scopes: [], createdAt: 1, expiresAt: 9999999999999, revokedAt: null, rotatedAt: null } as never;
    await store.putToken(token); await store.revokeToken("h1", 2000);
    await expect(store.putToken(token)).rejects.toThrow(/already exists/);
    expect((await store.getToken("h1"))?.revokedAt).toBe(2000);
  });
});
