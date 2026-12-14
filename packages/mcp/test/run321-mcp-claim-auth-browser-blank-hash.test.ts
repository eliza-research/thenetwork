import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-claim-auth-browser-blank-hash", () => {
  test("mcp-claim-auth-browser-blank-hash", () => {
    const store = new MemoryOAuthStore();
    await store.putAuthRequest({ id: "r1", browserHash: "", clientId: "c1", app: "slop", redirectUri: "https://app.example/cb", state: null, codeChallenge: "x", scopes: [], resource: "r", e164: null, personId: null, step: "phone", createdAt: 0, expiresAt: 10000 } as never);
    await expect(store.claimAuthRequestBrowser("r1", "  ", 0)).resolves.toBeUndefined();
    await expect(store.claimAuthRequestBrowser("r1", "hash1", 0)).resolves.toMatchObject({ browserHash: "hash1" });
  });
});
