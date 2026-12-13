import { describe, expect, it } from "vitest";
import { networkTarget, parseNetworkDelegation } from "../src/svc/network-delegation.ts";
describe("parseNetworkDelegation agentId", () => {
  it("refuses a non-UUID personal agent id", () => {
    const now = Date.UTC(2026, 0, 1);
    const target = networkTarget("ntwrk");
    const base = { ...target, version: 1, userId: "123e4567-e89b-42d3-a456-426614174000",
      organizationId: "123e4567-e89b-42d3-a456-426614174001", stewardUserId: "steward", e164: "+12125550101",
      issuedAt: now / 1000, expiresAt: now + 1800_000 };
    expect(parseNetworkDelegation({ ...base, agentId: `personal:${"-".repeat(36)}` }, target, now)).toBeUndefined();
    expect(parseNetworkDelegation({ ...base, agentId: "personal:123e4567-e89b-42d3-a456-426614174002" }, target, now)).toBeDefined();
  });
});
