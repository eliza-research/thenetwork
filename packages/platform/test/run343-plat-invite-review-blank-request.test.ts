import { describe, expect, test } from "vitest";
import { isMemberInvitationReviewId, memberInvitationReviewId } from "../src/invite-links.ts";

describe("plat-invite-review-blank-request", () => {
  test("plat-invite-review-blank-request", () => {
    expect(() => memberInvitationReviewId("", "slop", "a", "req-1")).toThrow("review id");
    expect(() => memberInvitationReviewId("key", "slop", "a", " ")).toThrow("review id");
    expect(isMemberInvitationReviewId(memberInvitationReviewId("key", "slop", "a", "req-1"))).toBe(true);
    expect(() => memberInvitationReviewId("key", "slop", " ", "req-1")).toThrow("review id");
    expect(memberInvitationReviewId(" key ", "slop", " a ", " req-1 ")).toBe(memberInvitationReviewId("key", "slop", "a", "req-1"));
  });
});
