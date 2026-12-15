import { describe, expect, test } from "vitest";
import { parseApprovedRelayPhotos } from "../src/svc/contract.ts";

describe("core-relay-photo-sha-case", () => {
  test("core-relay-photo-sha-case", () => {
    { const sha = "AB".repeat(32); const photo = { version: 1, app: "slop", itemId: "i1", threadId: "t1", senderMemberId: "m1", recipientMemberId: "m2", photoId: "ph_0123456789abcdef01234567", sha256: sha, bytes: 10, contentType: "image/jpeg", consentId: "c1", consentedAt: 1000, reviewId: "r1", reviewedAt: 2000, policyVersion: "v1", expiresAt: 3000 }; expect(parseApprovedRelayPhotos([photo])?.[0]?.sha256).toBe(sha.toLowerCase()); }
    { const sha = "ab".repeat(32); const photo = { version: 1, app: "slop", itemId: "i1", threadId: "t1", senderMemberId: "m1", recipientMemberId: "m2", photoId: "ph_0123456789abcdef01234567", sha256: sha, bytes: 10, contentType: "image/jpeg", consentId: "c1", consentedAt: 1000, reviewId: "r1", reviewedAt: 2000, policyVersion: "v1", expiresAt: 3000 }; expect(parseApprovedRelayPhotos([photo])?.[0]?.sha256).toBe(sha); }
  });
});
