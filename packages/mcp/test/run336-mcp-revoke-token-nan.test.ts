import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-revoke-token-nan", () => {
  test("mcp-revoke-token-nan", async () => {
    const store = new MemoryOAuthStore();
    await store.putToken({ hash: "h1", kind: "access", grantId: "g1", clientId: "c1", app: "ntwrk", resource: "https://example.com", scopes: [], createdAt: 1, expiresAt: 9999999999999, revokedAt: null, rotatedAt: null } as never);
    await store.revokeToken("h1", NaN); expect((await store.getToken("h1"))?.revokedAt).toBeNull();
    await store.revokeToken("h1", 2000); expect((await store.getToken("h1"))?.revokedAt).toBe(2000);
  });
});
