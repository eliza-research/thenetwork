import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-update-auth-blank-patch", () => {
  test("mcp-update-auth-blank-patch", async () => {
    const store = new MemoryOAuthStore();
    await store.putAuthRequest({ id: "r1", browserHash: "b", clientId: "c1", app: "ntwrk", redirectUri: "https://example.com/cb", state: null, codeChallenge: "x", scopes: [], resource: "https://example.com", e164: "+15551234567", personId: "p1", step: "consent", createdAt: 1, expiresAt: 9999999999999 } as never);
    await store.updateAuthRequest("r1", { e164: " ", personId: "" });
    expect(await store.getAuthRequest("r1")).toMatchObject({ e164: "+15551234567", personId: "p1" }); await store.updateAuthRequest("r1", { e164: " +442071234567 ", personId: " p2 " }); expect(await store.getAuthRequest("r1")).toMatchObject({ e164: "+442071234567", personId: "p2" });
  });
});
