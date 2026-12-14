import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-store-claim-blank-fingerprint", () => {
  test("mcp-store-claim-blank-fingerprint", async () => {
    const store = new MemoryOAuthStore(); store.grants.set("g1", { id: "g1", clientId: "c1", app: "ntwrk", phoneKey: "pk", personId: null, scopes: ["profile:write"], resource: "r", createdAt: 0, expiresAt: 100000, revokedAt: null } as never); const grant = { id: "g1", app: "ntwrk", phoneKey: "pk", personId: null } as never; expect(await store.claimProfileSubmission(grant, "  ", 10)).toBe("ProfileClaimRefused"); expect(await store.claimProfileSubmission(grant, "fp1", 10)).toBe("ProfileClaimStart");
    const store2 = new MemoryOAuthStore(); store2.grants.set("g1", { id: "g1", clientId: "c1", app: "ntwrk", phoneKey: "pk", personId: null, scopes: ["profile:write"], resource: "r", createdAt: 0, expiresAt: 100000, revokedAt: null } as never); const grant2 = { id: "g1", app: "ntwrk", phoneKey: "pk", personId: null } as never; expect(await store2.claimProfileSubmission(grant2, "fp1", 10)).toBe("ProfileClaimStart"); expect(await store2.claimProfileSubmission(grant2, "fp1", 10)).toBe("ProfileClaimPending");
  });
});
