import { describe, expect, test } from "vitest";
import { parseProfileReviewWithdrawalRequest } from "../src/svc/profile-review-withdrawal.ts";

describe("core-withdrawal-operation-type", () => {
  test("core-withdrawal-operation-type", () => {
    const base = { version: 2, operation: "withdraw", app: "ntwrk", personId: "123e4567-e89b-42d3-a456-426614174000", memberId: "m1", connectionId: "123e4567-e89b-42d3-a456-426614174001", withdrawalId: "123e4567-e89b-42d3-a456-426614174002", requestNonce: "123e4567-e89b-42d3-a456-426614174003" };
    expect(parseProfileReviewWithdrawalRequest({ ...base, operation: { toString: () => "withdraw" } })).toBeUndefined();
    expect(parseProfileReviewWithdrawalRequest({ ...base, app: { toString: () => "ntwrk" } })).toBeUndefined();
    expect(parseProfileReviewWithdrawalRequest(base)).toEqual(base);
  });
});
