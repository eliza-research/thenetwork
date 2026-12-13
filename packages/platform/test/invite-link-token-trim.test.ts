import { describe, expect, test } from "vitest";
import { memberInvitationHash, memberInvitationReviewId, newMemberInvitation } from "../src/invite-links.ts";
describe("invitation whitespace", () => {
  test("padded token and review inputs match the clean forms", () => {
    const { token, tokenHash } = newMemberInvitation("test-key", "slop");
    expect(memberInvitationHash("test-key", "slop", `  ${token}  `)).toBe(tokenHash);
    expect(memberInvitationHash("test-key", "slop", "not a token")).toBeUndefined();
    expect(memberInvitationReviewId("test-key", "slop", " member1 ", " req1 "))
      .toBe(memberInvitationReviewId("test-key", "slop", "member1", "req1"));
  });
});
