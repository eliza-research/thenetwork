import { describe, expect, test } from "vitest";
import { parseProfileReviewWithdrawalRequest } from "../src/svc/profile-review-withdrawal.ts";

describe("core-withdrawal-member-punctuation", () => {
  test("core-withdrawal-member-punctuation", () => {
    { const base = { version: 2, operation: "withdraw", app: "ntwrk", personId: "123e4567-e89b-42d3-a456-426614174000", connectionId: "123e4567-e89b-42d3-a456-426614174001", withdrawalId: "123e4567-e89b-42d3-a456-426614174002", requestNonce: "123e4567-e89b-42d3-a456-426614174003" }; expect(parseProfileReviewWithdrawalRequest({ ...base, memberId: "..." })).toBeUndefined(); expect(parseProfileReviewWithdrawalRequest({ ...base, memberId: "---" })).toBeUndefined(); }
    { const base = { version: 2, operation: "withdraw", app: "ntwrk", personId: "123e4567-e89b-42d3-a456-426614174000", connectionId: "123e4567-e89b-42d3-a456-426614174001", withdrawalId: "123e4567-e89b-42d3-a456-426614174002", requestNonce: "123e4567-e89b-42d3-a456-426614174003" }; expect(parseProfileReviewWithdrawalRequest({ ...base, memberId: "mem_123" })?.memberId).toBe("mem_123"); }
    { const base = { version: 2, operation: "withdraw", app: "ntwrk", personId: "123e4567-e89b-42d3-a456-426614174000", connectionId: "123e4567-e89b-42d3-a456-426614174001", withdrawalId: "123e4567-e89b-42d3-a456-426614174002", requestNonce: "123e4567-e89b-42d3-a456-426614174003" }; expect(parseProfileReviewWithdrawalRequest({ ...base, memberId: "_mem123" })?.memberId).toBe("_mem123"); expect(parseProfileReviewWithdrawalRequest({ ...base, memberId: ":.-_" })).toBeUndefined(); }
  });
});
