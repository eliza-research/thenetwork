import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-attach-blank-phone", () => {
  test("mcp-attach-blank-phone", async () => {
    const store = new MemoryOAuthStore();
    await store.putGrant({ id: "g1", app: "ntwrk", phoneKey: "", personId: null, clientId: "c1", scopes: [], createdAt: 0, expiresAt: 10000, revokedAt: null } as never);
    expect(await store.attachGrantPerson("g1", "p1", "", 100)).toBe(false);
    const store2 = new MemoryOAuthStore();
    await store2.putGrant({ id: "g1", app: "ntwrk", phoneKey: "ph1", personId: null, clientId: "c1", scopes: [], createdAt: 0, expiresAt: 10000, revokedAt: null } as never);
    expect(await store2.attachGrantPerson("g1", "  ", "ph1", 100)).toBe(false);
    expect(await store2.attachGrantPerson("g1", "p1", "ph1", 100)).toBe(true);
  });
});
