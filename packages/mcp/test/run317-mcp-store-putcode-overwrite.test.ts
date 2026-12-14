import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-store-putcode-overwrite", () => {
  test("mcp-store-putcode-overwrite", () => {
    const s = new MemoryOAuthStore();
    const code = { hash: "h1", grantId: "g1", clientId: "c1", redirectUri: "https://example.com/cb", codeChallenge: "x", resource: "r", scopes: [], createdAt: 0, expiresAt: 9999, usedAt: 50 } as never;
    await s.putCode(code);
    await expect(s.putCode({ ...(code as object), usedAt: null } as never)).rejects.toThrow("already exists");
  });
});
