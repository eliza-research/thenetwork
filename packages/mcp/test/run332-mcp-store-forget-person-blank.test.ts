import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-store-forget-person-blank", () => {
  test("mcp-store-forget-person-blank", async () => {
    const store = new MemoryOAuthStore(); await store.putGrant({ id: "g1", clientId: "c1", app: "ntwrk", phoneKey: "pk", personId: "", scopes: ["apps:read"], resource: "r", createdAt: 0, expiresAt: 100000, revokedAt: null } as never); expect(await store.forgetPerson("  ")).toEqual([]); expect(await store.getGrant("g1")).toBeDefined();
    expect(await store.forgetPerson("")).toEqual([]);
  });
});
