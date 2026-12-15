import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-claim-browser-nan", () => {
  test("mcp-claim-browser-nan", async () => {
    const store = new MemoryOAuthStore();
    await store.putAuthRequest({ id: "r1", browserHash: "", clientId: "c1", app: "ntwrk", redirectUri: "https://example.com/cb", state: null, codeChallenge: "x", scopes: [], resource: "https://example.com", e164: null, personId: null, step: "phone", createdAt: 1, expiresAt: 1000 } as never);
    expect(await store.claimAuthRequestBrowser("r1", "hash1", NaN)).toBeUndefined();
    expect((await store.claimAuthRequestBrowser("r1", "hash1", 500))?.browserHash).toBe("hash1");
  });
});
