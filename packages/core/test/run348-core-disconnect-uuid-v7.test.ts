import { describe, expect, test } from "vitest";
import { parseProfileReviewDisconnectRequest } from "../src/svc/profile-review-disconnect.ts";

describe("core-disconnect-uuid-v7", () => {
  test("core-disconnect-uuid-v7", () => {
    { const u = "0192b3c4-7d5e-7f60-8a1b-2c3d4e5f6a7b"; const req = { version: 1, operation: "disconnect", app: "ntwrk", personId: u, memberId: "m1", connectionId: u, revokedEventId: "e1", requestNonce: u }; expect(parseProfileReviewDisconnectRequest(req)).toEqual(req); }
    { const u = "123e4567-e89b-42d3-a456-426614174000"; const req = { version: 1, operation: "disconnect", app: "ntwrk", personId: u, memberId: "m1", connectionId: u, revokedEventId: "e1", requestNonce: u }; expect(parseProfileReviewDisconnectRequest(req)).toEqual(req); expect(parseProfileReviewDisconnectRequest({ ...req, personId: "not-a-uuid" })).toBeUndefined(); }
  });
});
