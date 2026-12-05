import { describe, expect, test } from "vitest";
import {
  parseProfileReviewSourceProof,
  type ProfileReviewSourceRequest,
} from "../src/svc/profile-review-source.ts";

const requestSha256 = "a".repeat(64);
const now = 1_700_000_001_000;

const validRequest: ProfileReviewSourceRequest = {
  version: 1,
  personId: "11111111-1111-4111-8111-111111111111",
  review: {
    version: 1,
    app: "ntwrk",
    memberId: "member-1",
    requestNonce: "22222222-2222-4222-8222-222222222222",
    pendingId: "33333333-3333-4333-8333-333333333333",
    action: "review",
  } as unknown as ProfileReviewSourceRequest["review"],
  consent: {
    connectionId: "44444444-4444-4444-8444-444444444444",
    source: "gmail",
    windowStart: 1_700_000_000_000,
    windowEnd: 1_700_000_060_000,
    timezone: "UTC",
    retainOnDisconnect: false,
    allowedKinds: ["interest"],
  },
};

const baseProof = {
  version: 1,
  purpose: "network-profile-learning-source-v1",
  requestSha256,
  requestNonce: validRequest.review.requestNonce,
  personId: validRequest.personId,
  app: validRequest.review.app,
  userId: "55555555-5555-4555-8555-555555555555",
  organizationId: "66666666-6666-4666-8666-666666666666",
  chatId: "personal:77777777-7777-4777-8777-777777777777",
  issuedAt: now - 1_000,
  expiresAt: now + 2_000,
  pendingExpiresAt: now + 60_000,
};

describe("parseProfileReviewSourceProof chatId UUID validation", () => {
  test("accepts a valid personal:<uuid> chatId", () => {
    expect(parseProfileReviewSourceProof(baseProof, validRequest, requestSha256, now)).toEqual(baseProof);
  });

  test("rejects malformed 36-char hex/hyphen chatId values that are not valid UUIDs", () => {
    expect(
      parseProfileReviewSourceProof(
        { ...baseProof, chatId: "personal:------------------------------------" },
        validRequest,
        requestSha256,
        now,
      ),
    ).toBeUndefined();
    expect(
      parseProfileReviewSourceProof(
        { ...baseProof, chatId: "personal:000000000000000000000000000000000000" },
        validRequest,
        requestSha256,
        now,
      ),
    ).toBeUndefined();
  });
});
