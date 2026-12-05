import { describe, expect, test } from "vitest";
import { parseProfileReviewDisconnectRequest } from "../src/svc/profile-review-disconnect.ts";

const validRequest = {
  version: 1,
  operation: "disconnect",
  app: "ntwrk",
  personId: "11111111-1111-4111-8111-111111111111",
  memberId: "member-1",
  connectionId: "22222222-2222-4222-8222-222222222222",
  revokedEventId: "evt-1",
  requestNonce: "33333333-3333-4333-8333-333333333333",
} as const;

describe("parseProfileReviewDisconnectRequest strict string validation", () => {
  test("accepts a valid request with string operation and app", () => {
    expect(parseProfileReviewDisconnectRequest(validRequest)).toEqual(validRequest);
  });

  test("rejects non-string operation and app values that coerce via String()", () => {
    expect(parseProfileReviewDisconnectRequest({ ...validRequest, operation: ["disconnect"] })).toBeUndefined();
    expect(parseProfileReviewDisconnectRequest({ ...validRequest, app: ["ntwrk"] })).toBeUndefined();
    expect(parseProfileReviewDisconnectRequest({ ...validRequest, operation: { toString: () => "delete" } })).toBeUndefined();
    expect(parseProfileReviewDisconnectRequest({ ...validRequest, app: { toString: () => "slop" } })).toBeUndefined();
  });
});
