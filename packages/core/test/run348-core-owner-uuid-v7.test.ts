import { describe, expect, test } from "vitest";
import { parseProfileReviewOwnerRequest } from "../src/svc/profile-review-owner.ts";

describe("core-owner-uuid-v7", () => {
  test("core-owner-uuid-v7", () => {
    { const base = { version: 1, channel: "blooio", messageId: "m1", app: "ntwrk", memberId: "u1", batchId: "0192b3c4-7d5e-7f60-8a1b-2c3d4e5f6a7b", action: "preview", commandSha256: "a".repeat(64), networkAuthority: { version: 1, routeId: "r1", generation: "g1", audience: "a1", realmId: "x1" }, requestNonce: "0192b3c4-7d5e-7f60-8a1b-2c3d4e5f6a7b" }; expect(parseProfileReviewOwnerRequest(base)?.action).toBe("preview"); }
    { const base = { version: 1, channel: "blooio", messageId: "m1", app: "ntwrk", memberId: "u1", batchId: "123e4567-e89b-42d3-a456-426614174000", action: "preview", commandSha256: "a".repeat(64), networkAuthority: { version: 1, routeId: "r1", generation: "g1", audience: "a1", realmId: "x1" }, requestNonce: "123e4567-e89b-42d3-a456-426614174000" }; expect(parseProfileReviewOwnerRequest(base)?.action).toBe("preview"); expect(parseProfileReviewOwnerRequest({ ...base, batchId: "not-a-uuid" })).toBeUndefined(); }
  });
});
