import { describe, expect, test } from "vitest";
import { networkTarget, parseNetworkDelegation } from "../src/svc/network-delegation.ts";

describe("core-delegation-steward-padded", () => {
  test("core-delegation-steward-padded", () => {
    { const target = networkTarget("ntwrk"); const now = Date.UTC(2026, 0, 1); const base = { ...target, version: 1, userId: "123e4567-e89b-42d3-a456-426614174000", organizationId: "123e4567-e89b-42d3-a456-426614174001", stewardUserId: " user-1 ", e164: "+12125550123", agentId: "personal:123e4567-e89b-42d3-a456-426614174002", issuedAt: Math.floor(now / 1000), expiresAt: now + 60000 }; expect(parseNetworkDelegation(base, target, now)).toBeUndefined(); }
    { const target = networkTarget("ntwrk"); const now = Date.UTC(2026, 0, 1); const base = { ...target, version: 1, userId: "123e4567-e89b-42d3-a456-426614174000", organizationId: "123e4567-e89b-42d3-a456-426614174001", stewardUserId: "user-1", e164: "+12125550123", agentId: "personal:123e4567-e89b-42d3-a456-426614174002", issuedAt: Math.floor(now / 1000), expiresAt: now + 60000 }; expect(parseNetworkDelegation(base, target, now)).toEqual(base); }
  });
});
