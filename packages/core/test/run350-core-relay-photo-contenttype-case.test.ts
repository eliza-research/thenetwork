import { describe, expect, test } from "vitest";
import { parseApprovedRelayPhotos } from "../src/svc/contract.ts";

describe("core-relay-photo-contenttype-case", () => {
  test("core-relay-photo-contenttype-case", () => {
    { const photos = parseApprovedRelayPhotos([{ version: 1, app: "ntwrk", itemId: "i1", threadId: "t1", senderMemberId: "m1", recipientMemberId: "m2", photoId: "ph_0123456789abcdef01234567", sha256: "a".repeat(64), bytes: 100, contentType: "Image/JPEG; charset=binary", consentId: "c1", consentedAt: 1000, reviewId: "r1", reviewedAt: 2000, policyVersion: "v1", expiresAt: 3000 }]); expect(photos).toHaveLength(1); expect(photos![0]!.contentType).toBe("image/jpeg"); }
    { const photo = { ...{ version: 1, app: "ntwrk", itemId: "i1", threadId: "t1", senderMemberId: "m1", recipientMemberId: "m2", photoId: "ph_0123456789abcdef01234567", sha256: "a".repeat(64), bytes: 100, contentType: "Image/JPEG; charset=binary", consentId: "c1", consentedAt: 1000, reviewId: "r1", reviewedAt: 2000, policyVersion: "v1", expiresAt: 3000 }, contentType: "image/png" }; expect(parseApprovedRelayPhotos([photo])![0]!.contentType).toBe("image/png"); expect(parseApprovedRelayPhotos([{ ...photo, contentType: "image/gif" }])).toBeUndefined(); }
  });
});
