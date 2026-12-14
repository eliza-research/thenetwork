import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-store-update-auth-blank-e164", () => {
  test("mcp-store-update-auth-blank-e164", async () => {
    const store = new MemoryOAuthStore(); await store.putAuthRequest({ id: "r1", browserHash: "", clientId: "c1", app: "ntwrk", redirectUri: "https://example.com/cb", state: null, codeChallenge: "x", scopes: [], resource: "r", e164: "+12125550101", personId: null, step: "code", createdAt: 0, expiresAt: 9999999999999 } as never); await store.updateAuthRequest("r1", { e164: "  " }); expect((await store.getAuthRequest("r1"))?.e164).toBe("+12125550101");
    await store.updateAuthRequest("r1", { e164: "+12125550102" }); expect((await store.getAuthRequest("r1"))?.e164).toBe("+12125550102");
  });
});
