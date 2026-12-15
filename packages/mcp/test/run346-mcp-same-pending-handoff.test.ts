import { describe, expect, test } from "vitest";
import { samePendingAuthPage } from "../src/store.ts";

describe("mcp-same-pending-handoff", () => {
  test("mcp-same-pending-handoff", () => {
    const req = (handoff: unknown) => ({ id: "r1", browserHash: "b", clientId: "c", app: "ntwrk", redirectUri: "https://example.com/cb", state: null, codeChallenge: "ch", scopes: [], resource: "r", e164: null, personId: null, step: "phone", handoff, createdAt: 0, expiresAt: 100000 }) as never;
    expect(samePendingAuthPage(req({ phase: "Offered" }), req({ phase: "Decided" }), 1000)).toBe(false);
    expect(samePendingAuthPage(req({ phase: "Offered" }), req({ phase: "Offered" }), 1000)).toBe(true);
  });
});
