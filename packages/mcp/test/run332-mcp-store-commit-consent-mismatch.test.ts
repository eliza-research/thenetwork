import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-store-commit-consent-mismatch", () => {
  test("mcp-store-commit-consent-mismatch", async () => {
    const store = new MemoryOAuthStore(); const req = { id: "r1", browserHash: "b", clientId: "c1", app: "ntwrk", redirectUri: "https://example.com/cb", state: null, codeChallenge: "ch", scopes: ["apps:read"], resource: "https://ntwrk.party/mcp", e164: "+12125550101", personId: null, step: "consent", createdAt: 0, expiresAt: 100000 } as never; await store.putAuthRequest(req); const grant = { id: "g1", clientId: "other", app: "ntwrk", phoneKey: "pk", personId: null, scopes: ["apps:read"], resource: "https://ntwrk.party/mcp", createdAt: 0, expiresAt: 100000, revokedAt: null } as never; const code = { hash: "h1", grantId: "g1", clientId: "other", redirectUri: "https://example.com/cb", codeChallenge: "ch", resource: "https://ntwrk.party/mcp", scopes: ["apps:read"], createdAt: 0, expiresAt: 100000, usedAt: null } as never; const audit = [{ at: 0, kind: "consent_granted", clientId: "other", grantId: "g1", app: "ntwrk", detail: null }, { at: 0, kind: "code_issued", clientId: "other", grantId: "g1", app: "ntwrk", detail: null }] as never; expect(await store.commitConsentGrant("r1", 1000, async () => true, { grant, code, audit })).toBe(false); expect(await store.getGrant("g1")).toBeUndefined();
    expect(await store.getAuthRequest("r1")).toBeDefined();
  });
});
