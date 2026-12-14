import { describe, expect, test } from "vitest";
import { parseProfileReviewOwnerRequest } from "../src/svc/profile-review-owner.ts";

describe("core-owner-request-array-coercion", () => {
  test("core-owner-request-array-coercion", () => {
    const base = { version: 1, channel: "blooio", messageId: "m1", app: "ntwrk", memberId: "u1", batchId: "123e4567-e89b-42d3-a456-426614174000", action: "preview", commandSha256: "a".repeat(64), networkAuthority: { version: 1, routeId: "r1", generation: "g1", audience: "a1", realmId: "x1" }, requestNonce: "123e4567-e89b-42d3-a456-426614174001" };
    expect(parseProfileReviewOwnerRequest({ ...base, channel: ["blooio"] })).toBeUndefined(); expect(parseProfileReviewOwnerRequest({ ...base, app: ["ntwrk"] })).toBeUndefined(); expect(parseProfileReviewOwnerRequest({ ...base, action: ["preview"] })).toBeUndefined();
    expect(parseProfileReviewOwnerRequest(base)?.action).toBe("preview");
  });
});
