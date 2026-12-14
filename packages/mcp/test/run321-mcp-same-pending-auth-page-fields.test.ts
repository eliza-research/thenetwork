import { describe, expect, test } from "vitest";
import { samePendingAuthPage } from "../src/store.ts";

describe("mcp-same-pending-auth-page-fields", () => {
  test("mcp-same-pending-auth-page-fields", () => {
    const req = { id: "r1", browserHash: "h1", clientId: "c1", app: "slop", redirectUri: "https://app.example/cb", state: "s", codeChallenge: "x", scopes: ["profile:read"], resource: "r", e164: null, personId: null, step: "consent", createdAt: 0, expiresAt: 10000 } as never;
    expect(samePendingAuthPage(req, { ...(req as object), scopes: ["profile:write"] } as never, 0)).toBe(false);
    expect(samePendingAuthPage(req, { ...(req as object), clientId: "c2" } as never, 0)).toBe(false);
    expect(samePendingAuthPage(req, req, 0)).toBe(true);
  });
});
