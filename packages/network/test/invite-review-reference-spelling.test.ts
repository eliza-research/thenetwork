import { describe, expect, test } from "vitest";
import { inviteReviewReference } from "../src/invitation.ts";
describe("inviteReviewReference spelling", () => {
  test("padded capitalised reference reads canonical, junk stays undefined", () => {
    const ref = `mir_${"a".repeat(32)}`;
    expect(inviteReviewReference(ref)).toBe(ref);
    expect(inviteReviewReference(` MIR_${"A".repeat(32)} `)).toBe(ref);
    expect(inviteReviewReference("mir_xyz")).toBeUndefined();
  });
});
