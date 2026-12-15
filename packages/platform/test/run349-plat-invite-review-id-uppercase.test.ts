import { describe, expect, test } from "vitest";
import { isMemberInvitationReviewId } from "../src/invite-links.ts";

describe("plat-invite-review-id-uppercase", () => {
  test("plat-invite-review-id-uppercase", () => {
    expect(isMemberInvitationReviewId("MIR_" + "A".repeat(32))).toBe(true);
    expect(isMemberInvitationReviewId("mir_" + "a".repeat(32))).toBe(true);
    expect(isMemberInvitationReviewId("mir_" + "a".repeat(31))).toBe(false);
  });
});
