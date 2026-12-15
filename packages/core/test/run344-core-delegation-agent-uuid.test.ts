import { describe, expect, test } from "vitest";
import { networkTarget, parseNetworkDelegation } from "../src/svc/network-delegation.ts";

describe("core-delegation-agent-uuid", () => {
  test("core-delegation-agent-uuid", () => {
    const uuid = "123e4567-e89b-42d3-a456-426614174000";
    const now = 1_700_000_000_000;
    const delegation = { ...networkTarget("ntwrk"), version: 1, userId: uuid, organizationId: uuid, stewardUserId: "steward1", e164: "+15551111111", agentId: `personal:${uuid}`, issuedAt: Math.floor(now / 1000), expiresAt: now + 600_000 };
    expect(parseNetworkDelegation(delegation, networkTarget("ntwrk"), now)).toBeDefined();
    expect(parseNetworkDelegation({ ...delegation, agentId: "personal:------------------------------------" }, networkTarget("ntwrk"), now)).toBeUndefined();
  });
});
