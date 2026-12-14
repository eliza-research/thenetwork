import { describe, expect, test } from "vitest";
import { checkCodeExchange, type AuthCode, type Grant, type Token } from "../src/store.ts";

const at = 1_700_000_000_000;
const grant: Grant = {
  id: "grant_1", clientId: "client_1", app: "ntwrk", phoneKey: "phone_hash", personId: "person_1",
  scopes: ["apps:read"], resource: "https://example.test/mcp", createdAt: at - 1000, expiresAt: at + 3_600_000, revokedAt: null,
};
const code: AuthCode = {
  hash: "code_hash", grantId: grant.id, clientId: grant.clientId, redirectUri: "https://client.example/callback",
  codeChallenge: "challenge", resource: grant.resource, scopes: grant.scopes,
  createdAt: at - 1000, expiresAt: at + 600_000, usedAt: null,
};
const token = (kind: Token["kind"], hash: string): Token => ({
  hash, kind, grantId: grant.id, clientId: grant.clientId, app: grant.app, resource: grant.resource,
  scopes: grant.scopes, createdAt: at, expiresAt: at + 1_800_000, revokedAt: null, rotatedAt: null,
});
const exchangeWith = (tokens: readonly [Token, Token]) => ({
  grant, code, tokens,
  audit: { kind: "token_issued" as const, clientId: grant.clientId, grantId: grant.id, app: grant.app, detail: null },
  now: () => at,
});

describe("checkCodeExchange prepared pair", () => {
  test("a duplicated or same-kind pair does not commit", () => {
    expect(checkCodeExchange(exchangeWith([token("access", "same"), token("refresh", "same")]), code, grant, at)).toBe("CodeNotCommitted");
    expect(checkCodeExchange(exchangeWith([token("access", "a1"), token("access", "a2")]), code, grant, at)).toBe("CodeNotCommitted");
    expect(checkCodeExchange(exchangeWith([token("refresh", "r1"), token("refresh", "r2")]), code, grant, at)).toBe("CodeNotCommitted");
  });

  test("one access and one refresh token still commit", () => {
    expect(checkCodeExchange(exchangeWith([token("access", "a1"), token("refresh", "r1")]), code, grant, at)).toBe("CodePairCommitted");
    expect(checkCodeExchange(exchangeWith([token("refresh", "r1"), token("access", "a1")]), code, grant, at)).toBe("CodePairCommitted");
  });
});
