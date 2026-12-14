import { describe, expect, test } from "vitest";
import { checkCodeExchange } from "../src/store.ts";

describe("mcp-store-prepared-token-binding", () => {
  test("mcp-store-prepared-token-binding", () => {
    const grant = { id: "g1", clientId: "c1", app: "ntwrk", phoneKey: "pk", personId: null, scopes: ["profile:read"], resource: "r", createdAt: 0, expiresAt: 100000, revokedAt: null }; const code = { hash: "h1", clientId: "c1", app: "ntwrk", grantId: "g1", expiresAt: 50000, usedAt: null }; const token = (kind: string, grantId: string) => ({ hash: kind + grantId, kind, grantId, clientId: "c1", app: "ntwrk", resource: "r", scopes: ["profile:read"], createdAt: 0, expiresAt: 40000, revokedAt: null, rotatedAt: null }); expect(checkCodeExchange({ grant, code, tokens: [token("access", "other"), token("refresh", "other")], audit: {}, now: () => 10 } as never, code as never, grant as never, 10)).toBe("CodeNotCommitted");
    const grant2 = { id: "g1", clientId: "c1", app: "ntwrk", phoneKey: "pk", personId: null, scopes: ["profile:read"], resource: "r", createdAt: 0, expiresAt: 100000, revokedAt: null }; const code2 = { hash: "h1", clientId: "c1", app: "ntwrk", grantId: "g1", expiresAt: 50000, usedAt: null }; const token2 = (kind: string) => ({ hash: kind, kind, grantId: "g1", clientId: "c1", app: "ntwrk", resource: "r", scopes: ["profile:read"], createdAt: 0, expiresAt: 40000, revokedAt: null, rotatedAt: null }); expect(checkCodeExchange({ grant: grant2, code: code2, tokens: [token2("access"), token2("refresh")], audit: {}, now: () => 10 } as never, code2 as never, grant2 as never, 10)).toBe("CodePairCommitted");
  });
});
