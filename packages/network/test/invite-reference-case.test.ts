import { describe, expect, it } from "vitest";
import { inviteReviewCommand, inviteReviewReference } from "../src/invitation.ts";

const ref = "mir_" + "ab12".repeat(8);

describe("inviteReviewReference normalisation", () => {
  it("reads an upper-case or padded reference as the same reference the command parser accepts", () => {
    expect(inviteReviewCommand("CHECK INVITE " + ref.toUpperCase())).toBe(ref);
    expect(inviteReviewReference(ref.toUpperCase())).toBe(ref);
    expect(inviteReviewReference(" " + ref + " ")).toBe(ref);
    expect(inviteReviewReference(ref)).toBe(ref);
  });
  it("still rejects malformed references", () => {
    expect(inviteReviewReference("mir_xyz")).toBeUndefined();
    expect(inviteReviewReference("mir_" + "g".repeat(32))).toBeUndefined();
    expect(inviteReviewReference(undefined)).toBeUndefined();
  });
});
