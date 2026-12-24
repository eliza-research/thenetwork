import { describe, expect, test } from "vitest";
import {
  parseProfileReviewDisconnectProof,
  parseProfileReviewDisconnectProofRequest,
  parseProfileReviewDisconnectRequest,
  type ProfileReviewDisconnectRequest,
} from "../src/svc/profile-review-disconnect.ts";

const UUID1 = "11111111-1111-4111-8111-111111111111";
const UUID2 = "22222222-2222-4222-8222-222222222222";
const UUID3 = "33333333-3333-4333-8333-333333333333";
const UUID4 = "44444444-4444-4444-8444-444444444444";
const UUID5 = "55555555-5555-4555-8555-555555555555";
const UUID6 = "66666666-6666-4666-8666-666666666666";
const HASH = "a".repeat(64);

const BASE_REQ: ProfileReviewDisconnectRequest = {
  version: 1,
  operation: "disconnect",
  app: "love",
  personId: UUID1,
  memberId: "m-1",
  connectionId: UUID2,
  revokedEventId: "rev-1",
  requestNonce: UUID3,
};

const BASE_PROOF = {
  ...BASE_REQ,
  purpose: "network-profile-review-revoked-owner-v1" as const,
  requestSha256: HASH,
  userId: UUID4,
  organizationId: UUID5,
  chatId: `personal:${UUID6}`,
  connectionState: "revoked" as const,
  revokedAt: 1000,
  issuedAt: 2000,
  expiresAt: 10_000,
};

describe("profile-review-disconnect hardening", () => {
  test("rejects non-string operation objects that coerce via toString()", () => {
    const forged = { ...BASE_REQ, operation: { toString: () => "delete" } };
    expect(parseProfileReviewDisconnectRequest(forged)).toBeUndefined();
  });

  test("rejects proofs when the reference request itself or requestSha256 is invalid", () => {
    const badReq = { ...BASE_REQ, personId: "not-a-uuid" } as ProfileReviewDisconnectRequest;
    const proofMatchingBadReq = { ...BASE_PROOF, personId: "not-a-uuid" };
    expect(parseProfileReviewDisconnectProof(proofMatchingBadReq, badReq, HASH, 5000)).toBeUndefined();
    expect(
      parseProfileReviewDisconnectProof(
        BASE_PROOF,
        BASE_REQ,
        { toString: () => HASH } as unknown as string,
        5000,
      ),
    ).toBeUndefined();
  });

  test("returns fresh plain snapshots immune to getter TOCTOU and post-parse mutation", () => {
    let reads = 0;
    const getterReq = { ...BASE_REQ };
    Object.defineProperty(getterReq, "operation", {
      enumerable: true,
      get() {
        reads++;
        return reads === 1 ? "disconnect" : "delete";
      },
    });
    const parsedReq = parseProfileReviewDisconnectRequest(getterReq);
    expect(parsedReq).toEqual(BASE_REQ);
    expect(parsedReq).not.toBe(getterReq);
    expect(parsedReq?.operation).toBe("disconnect");

    const wrapper = { request: { ...BASE_REQ }, requestSha256: HASH };
    const parsedWrapper = parseProfileReviewDisconnectProofRequest(wrapper);
    expect(parsedWrapper).toEqual({ request: BASE_REQ, requestSha256: HASH });
    wrapper.request.operation = "delete";
    expect(parsedWrapper?.request.operation).toBe("disconnect");

    const mutableProof = { ...BASE_PROOF };
    const parsedProof = parseProfileReviewDisconnectProof(mutableProof, BASE_REQ, HASH, 5000);
    expect(parsedProof).toEqual(BASE_PROOF);
    mutableProof.operation = "delete";
    expect(parsedProof?.operation).toBe("disconnect");
  });
});
