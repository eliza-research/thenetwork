import { describe, expect, test } from "vitest";
import {
  parseProfileReviewWithdrawalProof,
  parseProfileReviewWithdrawalProofRequest,
  parseProfileReviewWithdrawalRequest,
  type ProfileReviewWithdrawalRequest,
} from "../src/svc/profile-review-withdrawal.ts";

const UUID1 = "11111111-1111-4111-8111-111111111111";
const UUID2 = "22222222-2222-4222-8222-222222222222";
const UUID3 = "33333333-3333-4333-8333-333333333333";
const UUID4 = "44444444-4444-4444-8444-444444444444";
const UUID5 = "55555555-5555-4555-8555-555555555555";
const UUID6 = "66666666-6666-4666-8666-666666666666";
const UUID7 = "77777777-7777-4777-8777-777777777777";
const HASH = "b".repeat(64);
const CMD_HASH = "c".repeat(64);

const BASE_REQ: ProfileReviewWithdrawalRequest = {
  version: 2,
  operation: "withdraw",
  app: "friendship",
  personId: UUID1,
  memberId: "m-2",
  connectionId: UUID2,
  withdrawalId: UUID3,
  requestNonce: UUID4,
};

const BASE_PROOF = {
  ...BASE_REQ,
  purpose: "network-profile-review-withdrawal-v2" as const,
  requestSha256: HASH,
  userId: UUID5,
  organizationId: UUID6,
  chatId: `personal:${UUID7}`,
  cutoffAt: 1000,
  issuedAt: 2000,
  expiresAt: 10_000,
  channel: "blooio" as const,
  messageId: "msg-123",
  commandSha256: CMD_HASH,
};

describe("profile-review-withdrawal hardening", () => {
  test("rejects non-string operation and channel objects that coerce via toString()", () => {
    expect(
      parseProfileReviewWithdrawalRequest({
        ...BASE_REQ,
        operation: { toString: () => "delete" },
      }),
    ).toBeUndefined();
    expect(
      parseProfileReviewWithdrawalProof(
        { ...BASE_PROOF, channel: { toString: () => "twilio" } },
        BASE_REQ,
        HASH,
        5000,
      ),
    ).toBeUndefined();
  });

  test("returns fresh plain snapshots immune to getter TOCTOU and caller mutation", () => {
    let opReads = 0;
    const getterReq = { ...BASE_REQ };
    Object.defineProperty(getterReq, "operation", {
      enumerable: true,
      get() {
        opReads++;
        return opReads === 1 ? "withdraw" : "delete";
      },
    });
    const parsedReq = parseProfileReviewWithdrawalRequest(getterReq);
    expect(parsedReq).toEqual(BASE_REQ);
    expect(parsedReq).not.toBe(getterReq);
    expect(parsedReq?.operation).toBe("withdraw");

    const wrapper = { request: { ...BASE_REQ }, requestSha256: HASH };
    const parsedWrapper = parseProfileReviewWithdrawalProofRequest(wrapper);
    expect(parsedWrapper).toEqual({ request: BASE_REQ, requestSha256: HASH });
    wrapper.request.operation = "delete";
    expect(parsedWrapper?.request.operation).toBe("withdraw");

    let chReads = 0;
    const getterProof = { ...BASE_PROOF };
    Object.defineProperty(getterProof, "channel", {
      enumerable: true,
      get() {
        chReads++;
        return chReads === 1 ? "blooio" : "twilio";
      },
    });
    const parsedProof = parseProfileReviewWithdrawalProof(getterProof, BASE_REQ, HASH, 5000);
    expect(parsedProof).toEqual(BASE_PROOF);
    expect(parsedProof?.channel).toBe("blooio");
  });
});
