import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-claim-blank-fingerprint", () => {
  test("mcp-claim-blank-fingerprint", async () => {
    const store = new MemoryOAuthStore();
    const grant = { id: "g1", app: "ntwrk", phoneKey: "ph1", personId: "p1", clientId: "c1", scopes: ["profile:write"], createdAt: 0, expiresAt: 10000, revokedAt: null };
    await store.putGrant(grant as never);
    expect(await store.claimProfileSubmission(grant as never, "  ", 100)).not.toBe("ProfileClaimStart");
    expect(await store.claimProfileSubmission(grant as never, " fp1 ", 100)).toBe("ProfileClaimStart");
    expect(await store.claimProfileSubmission(grant as never, "fp1", 100)).not.toBe("ProfileClaimStart");
    expect(await store.finishProfileSubmission("g1", "fp1", true)).toBe(true);
  });
});
