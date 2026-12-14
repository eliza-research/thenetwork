import { describe, expect, test } from "vitest";
import { isMemberInvitationReviewId, memberInvitationReviewId } from "../src/invite-links.ts";

describe("plat-invite-review-id-blank", () => {
  test("plat-invite-review-id-blank", () => {
    expect(() => memberInvitationReviewId("", "ntwrk" as never, "", "")).toThrow(); expect(() => memberInvitationReviewId("secret-key", "ntwrk" as never, "m1", " ")).toThrow();
    expect(isMemberInvitationReviewId(memberInvitationReviewId("secret-key", "ntwrk" as never, "m1", "r1"))).toBe(true);
  });
});
