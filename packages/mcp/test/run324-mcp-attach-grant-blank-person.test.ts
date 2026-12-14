import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-attach-grant-blank-person", () => {
  test("mcp-attach-grant-blank-person", async () => {
    const store = new MemoryOAuthStore(); store.grants.set("g1", { id: "g1", app: "peon", phoneKey: "pk", personId: null, expiresAt: 9999, revokedAt: null, scopes: [] } as never); await expect(store.attachGrantPerson("g1", "  ", "pk", 1000)).resolves.toBe(false); await expect(store.attachGrantPerson("g1", "person1", "pk", 1000)).resolves.toBe(true);
    await expect(store.attachGrantPerson("g1", "person2", "pk", 1000)).resolves.toBe(false);
  });
});
