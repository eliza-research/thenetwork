import { describe, expect, test } from "vitest";
import { checkCodeExchange } from "../src/store.ts";

describe("mcp-code-exchange-token-kinds", () => {
  test("mcp-code-exchange-token-kinds", () => {
    const grant = { id: "g1", clientId: "c1", app: "ntwrk", phoneKey: "pk", personId: null, scopes: [], resource: "r", createdAt: 0, expiresAt: 100000, revokedAt: null } as never;
    const code = { hash: "h", grantId: "g1", clientId: "c1", redirectUri: "https://example.com/cb", codeChallenge: "ch", resource: "r", scopes: [], createdAt: 0, expiresAt: 50000, usedAt: null } as never;
    const token = (kind: string, hash: string) => ({ hash, kind, grantId: "g1", clientId: "c1", app: "ntwrk", resource: "r", scopes: [], createdAt: 0, expiresAt: 50000, revokedAt: null, rotatedAt: null }) as never;
    const exchange = (tokens: never[]) => ({ grant, code, tokens, audit: { kind: "token_issued", clientId: "c1", grantId: "g1", app: "ntwrk", detail: null }, now: () => 1000 }) as never;
    expect(checkCodeExchange(exchange([token("access", "a"), token("access", "b")]), code, grant, 1000)).toBe("CodeNotCommitted");
    expect(checkCodeExchange(exchange([token("access", "a"), token("refresh", "b")]), code, grant, 1000)).toBe("CodePairCommitted");
  });
});
