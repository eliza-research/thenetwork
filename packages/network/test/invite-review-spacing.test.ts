import { describe, expect, test } from "vitest";
import { inviteReviewCommand } from "../src/invitation.ts";

const REF = `mir_${"a".repeat(32)}`;

describe("inviteReviewCommand spacing and colon forms", () => {
  test("extra spacing, a tab and a colon read like the canonical command", () => {
    expect(inviteReviewCommand(`check invite ${REF}`)).toBe(REF);
    expect(inviteReviewCommand(`check  invite   ${REF}`)).toBe(REF);
    expect(inviteReviewCommand(`check\tinvite ${REF}`)).toBe(REF);
    expect(inviteReviewCommand(`check invite: ${REF}`)).toBe(REF);
    expect(inviteReviewCommand(`check invite:${REF}?`)).toBe(REF);
  });

  test("trailing words and malformed references still do not read", () => {
    expect(inviteReviewCommand(`check invite ${REF} please`)).toBeUndefined();
    expect(inviteReviewCommand("check invite mir_abc")).toBeUndefined();
    expect(inviteReviewCommand(`check invitee ${REF}`)).toBeUndefined();
  });
});
