import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-store-update-auth-patch-fields", () => {
  test("mcp-store-update-auth-patch-fields", async () => {
    const store = new MemoryOAuthStore(); await store.putAuthRequest({ id: "r1", browserHash: "b", clientId: "c1", app: "ntwrk", redirectUri: "https://example.com/cb", state: null, codeChallenge: "ch", scopes: ["apps:read"], resource: "r", e164: null, personId: null, step: "phone", createdAt: 0, expiresAt: 100000 } as never); await store.updateAuthRequest("r1", { step: "code", clientId: "evil", expiresAt: 999999999 } as never); const saved = await store.getAuthRequest("r1"); expect(saved?.step).toBe("code"); expect(saved?.clientId).toBe("c1"); expect(saved?.expiresAt).toBe(100000);
    await store.updateAuthRequest("r1", { e164: "+12125550101" }); expect((await store.getAuthRequest("r1"))?.e164).toBe("+12125550101");
  });
});
