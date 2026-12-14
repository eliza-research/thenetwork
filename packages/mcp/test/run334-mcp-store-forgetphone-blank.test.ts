import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-store-forgetphone-blank", () => {
  test("mcp-store-forgetphone-blank", async () => {
    const store = new MemoryOAuthStore(); await store.putGrant({ id: "g1", clientId: "c1", app: "ntwrk", phoneKey: "", personId: null, scopes: ["membership:read"], resource: "r", createdAt: 0, expiresAt: 10000, revokedAt: null });
    expect(await store.forgetPhone(" ", "")).toBe(0); expect(await store.getGrant("g1")).toBeDefined();
    expect(await store.forgetPhone("", "+12125550101")).toBe(0); expect(await store.getGrant("g1")).toBeDefined();
  });
});
