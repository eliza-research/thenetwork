import { describe, expect, test } from "vitest";
import { parseProfileReviewSourceRequest } from "../src/svc/profile-review-source.ts";

describe("core-source-uuid-v7", () => {
  test("core-source-uuid-v7", () => {
    { const review = { version: 1, channel: "blooio", messageId: "m1", app: "ntwrk", memberId: "u1", batchId: "123e4567-e89b-42d3-a456-426614174000", action: "collect", commandSha256: "a".repeat(64), networkAuthority: { version: 1, routeId: "r1", generation: "g1", audience: "a1", realmId: "x1" }, requestNonce: "123e4567-e89b-42d3-a456-426614174000" }; const req = { version: 1, review, personId: "0192b3c4-7d5e-7f60-8a1b-2c3d4e5f6a7b", consent: { connectionId: "0192b3c4-7d5e-7f60-8a1b-2c3d4e5f6a7b", source: "gmail", windowStart: 0, windowEnd: 1000, timezone: "UTC", allowedKinds: ["interest"], retainOnDisconnect: false } }; expect(parseProfileReviewSourceRequest(req)).toEqual(req); }
    { const review = { version: 1, channel: "blooio", messageId: "m1", app: "ntwrk", memberId: "u1", batchId: "123e4567-e89b-42d3-a456-426614174000", action: "collect", commandSha256: "a".repeat(64), networkAuthority: { version: 1, routeId: "r1", generation: "g1", audience: "a1", realmId: "x1" }, requestNonce: "123e4567-e89b-42d3-a456-426614174000" }; const req = { version: 1, review, personId: "123e4567-e89b-42d3-a456-426614174000", consent: { connectionId: "123e4567-e89b-42d3-a456-426614174000", source: "gmail", windowStart: 0, windowEnd: 1000, timezone: "UTC", allowedKinds: ["interest"], retainOnDisconnect: false } }; expect(parseProfileReviewSourceRequest(req)).toEqual(req); expect(parseProfileReviewSourceRequest({ ...req, personId: "not-a-uuid" })).toBeUndefined(); }
  });
  test("run349 follow-up", () => {
    const v7 = "0192b3c4-7d5e-7f60-8a1b-2c3d4e5f6a7b";
    const review = { version: 1, channel: "blooio", messageId: "m1", app: "ntwrk", memberId: "u1", batchId: v7, action: "collect", commandSha256: "a".repeat(64), networkAuthority: { version: 1, routeId: "r1", generation: "g1", audience: "a1", realmId: "x1" }, requestNonce: v7 };
    const req = { version: 1, review, personId: v7, consent: { connectionId: v7, source: "gmail", windowStart: 0, windowEnd: 1000, timezone: "UTC", allowedKinds: ["interest"], retainOnDisconnect: false } };
    expect(parseProfileReviewSourceRequest(req)).toEqual(req);
    expect(parseProfileReviewSourceRequest({ ...req, review: { ...review, batchId: "not-a-uuid" } })).toBeUndefined();
  });
});
