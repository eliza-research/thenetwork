import { describe, expect, test } from "vitest";
import { parseProfileReviewDisconnectProof } from "../src/svc/profile-review-disconnect.ts";

describe("core-disconnect-proof-request-validation", () => {
  test("core-disconnect-proof-request-validation", () => {
    const uuid = "11111111-1111-4111-8111-111111111111"; const sha = "a".repeat(64); const request = { version: 1, operation: "disconnect", app: "ntwrk", personId: "not-a-uuid", memberId: "m1", connectionId: uuid, revokedEventId: "e1", requestNonce: uuid } as never; const proof = { ...(request as object), purpose: "network-profile-review-revoked-owner-v1", requestSha256: sha, userId: uuid, organizationId: uuid, chatId: `personal:${uuid}`, connectionState: "revoked", revokedAt: 900, issuedAt: 1000, expiresAt: 2000 }; expect(parseProfileReviewDisconnectProof(proof, request, sha, 1500)).toBeUndefined();
    { const uuid = "11111111-1111-4111-8111-111111111111"; const sha = "a".repeat(64); const request = { version: 1, operation: "disconnect", app: "ntwrk", personId: uuid, memberId: "m1", connectionId: uuid, revokedEventId: "e1", requestNonce: uuid } as never; const proof = { ...(request as object), purpose: "network-profile-review-revoked-owner-v1", requestSha256: sha, userId: uuid, organizationId: uuid, chatId: `personal:${uuid}`, connectionState: "revoked", revokedAt: 900, issuedAt: 1000, expiresAt: 2000 }; expect(parseProfileReviewDisconnectProof(proof, request, sha, 1500)).toBeDefined(); }
  });
});
