import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-revoke-grant-nan", () => {
  test("mcp-revoke-grant-nan", async () => {
    const store = new MemoryOAuthStore(); const grant = { id: "g1", clientId: "c1", app: "ntwrk", phoneKey: "pk", personId: null, scopes: [], resource: "https://example.com", createdAt: 1, expiresAt: 9999999999999, revokedAt: null } as never;
    await store.putGrant(grant);
    expect(await store.revokeGrant("g1", NaN)).toBe(false); expect((await store.getGrant("g1"))?.revokedAt).toBeNull();
    expect(await store.revokeGrant("g1", 2000)).toBe(true); expect((await store.getGrant("g1"))?.revokedAt).toBe(2000);
  });
});
