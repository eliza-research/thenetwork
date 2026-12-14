import { describe, expect, test } from "vitest";
import { parseProfileReviewDisconnectRequest } from "../src/svc/profile-review-disconnect.ts";

describe("core-disconnect-bounded-id", () => {
  test("core-disconnect-bounded-id", () => {
    const u = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const req = { version: 1, operation: "disconnect", app: "ntwrk", personId: u, memberId: "...", connectionId: u, revokedEventId: "e1", requestNonce: u };
    expect(parseProfileReviewDisconnectRequest(req)).toBeUndefined();
    expect(parseProfileReviewDisconnectRequest({ ...req, memberId: "m1" })).toBeDefined();
  });
});
