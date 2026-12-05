import { describe, expect, it } from "vitest";
import {
  parseProfileReviewWithdrawalProof,
  parseProfileReviewWithdrawalRequest,
  type ProfileReviewWithdrawalRequest,
} from "../src/svc/profile-review-withdrawal.js";

const VALID_UUID = "11111111-1111-4111-8111-111111111111";
const VALID_DIGEST = "a".repeat(64);

function makeValidRequest(): ProfileReviewWithdrawalRequest {
  return {
    version: 2,
    operation: "withdraw",
    app: "ntwrk",
    personId: VALID_UUID,
    memberId: "member_123",
    connectionId: VALID_UUID,
    withdrawalId: VALID_UUID,
    requestNonce: VALID_UUID,
  };
}

function makeValidProof(req: ProfileReviewWithdrawalRequest) {
  return {
    ...req,
    purpose: "network-profile-review-withdrawal-v2" as const,
    requestSha256: VALID_DIGEST,
    userId: VALID_UUID,
    organizationId: VALID_UUID,
    chatId: `personal:${VALID_UUID}`,
    cutoffAt: 1000,
    issuedAt: 2000,
    expiresAt: 12000,
    channel: "blooio" as const,
    messageId: "msg_123",
    commandSha256: VALID_DIGEST,
  };
}

describe("profile-review-withdrawal strict string validation", () => {
  it("rejects non-string operation and app values that coerce via String()", () => {
    const valid = makeValidRequest();
    expect(parseProfileReviewWithdrawalRequest(valid)).toEqual(valid);

    expect(
      parseProfileReviewWithdrawalRequest({
        ...valid,
        operation: ["withdraw"],
      }),
    ).toBeUndefined();

    expect(
      parseProfileReviewWithdrawalRequest({
        ...valid,
        app: ["ntwrk"],
      }),
    ).toBeUndefined();
  });

  it("rejects non-string channel values in parseProfileReviewWithdrawalProof", () => {
    const req = makeValidRequest();
    const validProof = makeValidProof(req);
    expect(parseProfileReviewWithdrawalProof(validProof, req, VALID_DIGEST, 5000)).toEqual(validProof);

    expect(
      parseProfileReviewWithdrawalProof(
        {
          ...validProof,
          channel: ["blooio"],
        },
        req,
        VALID_DIGEST,
        5000,
      ),
    ).toBeUndefined();
  });
});
