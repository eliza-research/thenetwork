import { describe, expect, test } from "vitest";
import { parseProfileReviewWithdrawalRequest } from "../src/svc/profile-review-withdrawal.ts";

describe("core-withdrawal-uuid-v7", () => {
  test("core-withdrawal-uuid-v7", () => {
    { const base = { version: 2, operation: "withdraw", app: "ntwrk", personId: "0192b3c4-7d5e-7f60-8a1b-2c3d4e5f6a7b", memberId: "m1", connectionId: "0192b3c4-7d5e-7f60-8a1b-2c3d4e5f6a7c", withdrawalId: "0192b3c4-7d5e-7f60-8a1b-2c3d4e5f6a7d", requestNonce: "0192b3c4-7d5e-7f60-8a1b-2c3d4e5f6a7e" }; expect(parseProfileReviewWithdrawalRequest(base)).toEqual(base); }
    { const base = { version: 2, operation: "withdraw", app: "ntwrk", personId: "123e4567-e89b-42d3-a456-426614174000", memberId: "m1", connectionId: "123e4567-e89b-42d3-a456-426614174001", withdrawalId: "123e4567-e89b-42d3-a456-426614174002", requestNonce: "123e4567-e89b-42d3-a456-426614174003" }; expect(parseProfileReviewWithdrawalRequest(base)).toEqual(base); expect(parseProfileReviewWithdrawalRequest({ ...base, personId: "not-a-uuid" })).toBeUndefined(); }
  });
});
