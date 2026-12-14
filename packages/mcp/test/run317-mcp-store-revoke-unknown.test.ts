import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-store-revoke-unknown", () => {
  test("mcp-store-revoke-unknown", () => {
    const s = new MemoryOAuthStore();
    await s.putToken({ hash: "h1", kind: "access", grantId: "ghost", clientId: "c1", app: "ntwrk", resource: "r", scopes: [], createdAt: 0, expiresAt: 9999, revokedAt: null, rotatedAt: null } as never);
    expect(await s.revokeGrant("ghost", 100)).toBe(false);
    expect((await s.getToken("h1"))?.revokedAt).toBeNull();
  });
});
