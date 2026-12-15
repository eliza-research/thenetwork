import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-sweep-nonfinite-at", () => {
  test("mcp-sweep-nonfinite-at", async () => {
    const store = new MemoryOAuthStore();
    await store.putToken({ hash: "h1", kind: "access", grantId: "g1", clientId: "c1", app: "ntwrk", resource: "https://example.com", scopes: [], createdAt: 1, expiresAt: 1000, revokedAt: null, rotatedAt: null } as never);
    await expect(store.sweep(NaN)).rejects.toThrow("finite"); expect(await store.getToken("h1")).toBeDefined();
    await store.sweep(2000); expect(await store.getToken("h1")).toBeUndefined();
  });
});
