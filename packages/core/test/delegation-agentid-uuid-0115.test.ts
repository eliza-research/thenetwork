import { describe, expect, test } from "vitest";
import { networkTarget, parseNetworkDelegation } from "../src/svc/network-delegation.ts";

const now = 1_700_000_000_000;
const target = networkTarget("ntwrk");
const delegation = (agentId: string) => ({
  ...target,
  version: 1,
  userId: "123e4567-e89b-42d3-a456-426614174000",
  organizationId: "123e4567-e89b-42d3-a456-426614174001",
  stewardUserId: "steward",
  e164: "+12125550100",
  agentId,
  issuedAt: 1_700_000_000,
  expiresAt: now + 600_000,
});

describe("parseNetworkDelegation agent id", () => {
  test("36 hyphens after personal: do not name an agent", () => {
    expect(parseNetworkDelegation(delegation(`personal:${"-".repeat(36)}`), target, now)).toBeUndefined();
    expect(parseNetworkDelegation(delegation(`personal:${"a".repeat(36)}`), target, now)).toBeUndefined();
  });

  test("a personal UUID agent id still parses", () => {
    const parsed = parseNetworkDelegation(
      delegation("personal:123e4567-e89b-42d3-a456-426614174002"), target, now);
    expect(parsed?.agentId).toBe("personal:123e4567-e89b-42d3-a456-426614174002");
  });
});
