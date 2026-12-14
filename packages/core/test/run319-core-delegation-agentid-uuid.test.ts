import { describe, expect, test } from "vitest";
import { networkTarget, parseNetworkDelegation } from "../src/svc/network-delegation.ts";

describe("core-delegation-agentid-uuid", () => {
  test("core-delegation-agentid-uuid", () => {
    const target = networkTarget("ntwrk"); const now = Date.now();
    const base = { version: 1, ...target, userId: "123e4567-e89b-42d3-a456-426614174000", organizationId: "123e4567-e89b-42d3-a456-426614174001", stewardUserId: "s1", e164: "+12125550147", issuedAt: Math.floor(now / 1000), expiresAt: now + 60000 };
    expect(parseNetworkDelegation({ ...base, agentId: "personal:" + "-".repeat(36) }, target, now)).toBeUndefined();
    expect(parseNetworkDelegation({ ...base, agentId: "personal:123e4567-e89b-42d3-a456-426614174000" }, target, now)).toBeDefined();
  });
});
