import { describe, expect, test } from "vitest";
import { checkCodeExchange } from "../src/store.ts";

describe("mcp-code-exchange-same-hash-pair", () => {
  test("mcp-code-exchange-same-hash-pair", () => {
    const grant = { id: "g1", clientId: "c1", app: "ntwrk", phoneKey: "p1", personId: null, scopes: [], resource: "r", createdAt: 0, expiresAt: 100000, revokedAt: null };
    const code = { hash: "codehash", grantId: "g1", clientId: "c1", redirectUri: "https://example.com/cb", codeChallenge: "ch", resource: "r", scopes: [], createdAt: 0, expiresAt: 100000, usedAt: null };
    const token = (kind: string) => ({ hash: "samehash", kind, grantId: "g1", clientId: "c1", app: "ntwrk", resource: "r", scopes: [], createdAt: 0, expiresAt: 50000, revokedAt: null, rotatedAt: null });
    const exchange = { grant, code, tokens: [token("access"), token("refresh")], audit: { kind: "token_issued", clientId: "c1", grantId: "g1", app: "ntwrk", detail: null }, now: () => 1000 };
    expect(checkCodeExchange(exchange as never, code as never, grant as never, 1000)).toBe("CodeNotCommitted");
  });
  test("run349 follow-up", () => {
    const grant = { id: "g1", clientId: "c1", app: "ntwrk", phoneKey: "p1", personId: null, scopes: [], resource: "r", createdAt: 0, expiresAt: 100000, revokedAt: null };
    const code = { hash: "codehash", grantId: "g1", clientId: "c1", redirectUri: "https://example.com/cb", codeChallenge: "ch", resource: "r", scopes: [], createdAt: 0, expiresAt: 100000, usedAt: null };
    const token = (kind: string, hash: string) => ({ hash, kind, grantId: "g1", clientId: "c1", app: "ntwrk", resource: "r", scopes: [], createdAt: 0, expiresAt: 50000, revokedAt: null, rotatedAt: null });
    const exchange = (tokens: unknown[]) => ({ grant, code, tokens, audit: { kind: "token_issued", clientId: "c1", grantId: "g1", app: "ntwrk", detail: null }, now: () => 1000 });
    expect(checkCodeExchange(exchange([token("access", "h1")]) as never, code as never, grant as never, 1000)).toBe("CodeNotCommitted");
    expect(checkCodeExchange(exchange([token("access", "h1"), token("access", "h2")]) as never, code as never, grant as never, 1000)).toBe("CodeNotCommitted");
    expect(checkCodeExchange(exchange([token("access", "h1"), token("refresh", "h2")]) as never, code as never, grant as never, 1000)).toBe("CodePairCommitted");
  });
});
