import { describe, expect, test } from "vitest";
import { parseApprovedRelayPhotos } from "../src/svc/contract.ts";

describe("core-relay-photos-duplicate-sha", () => {
  test("core-relay-photos-duplicate-sha", () => {
    const photo = (photoId: string) => ({ version: 1, app: "ntwrk", itemId: "i1", threadId: "t1", senderMemberId: "m1", recipientMemberId: "m2", photoId, sha256: "a".repeat(64), bytes: 10, contentType: "image/png", consentId: "c1", consentedAt: 1000, reviewId: "r1", reviewedAt: 1000, policyVersion: "v1", expiresAt: 2000 });
    expect(parseApprovedRelayPhotos([photo(`ph_${"1".repeat(24)}`), photo(`ph_${"2".repeat(24)}`)])).toBeUndefined();
  });
});
