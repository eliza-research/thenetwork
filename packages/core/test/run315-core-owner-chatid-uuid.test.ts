import { describe, expect, test } from "vitest";
import { parseProfileReviewOwnerProof } from "../src/svc/profile-review-owner.ts";

describe("core-owner-chatid-uuid", () => {
  test("core-owner-chatid-uuid", () => {
    // proof fixture with chatId "personal:------------------------------------" (36 dashes)
    expect(parseProfileReviewOwnerProof(proof, request, selectorSha256, now)).toBeUndefined();
  });
});
