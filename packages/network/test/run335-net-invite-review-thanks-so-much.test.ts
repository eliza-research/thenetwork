import { describe, expect, test } from "vitest";
import { inviteReviewCommand } from "../src/invitation.ts";

describe("net-invite-review-thanks-so-much", () => {
  test("net-invite-review-thanks-so-much", () => {
    const ref = `mir_${"a".repeat(32)}`;
    expect(inviteReviewCommand(`check invite ${ref} thank you so much`)).toBe(ref);
    expect(inviteReviewCommand(`please check invite ${ref}`)).toBe(ref); expect(inviteReviewCommand("check invite please")).toBeUndefined(); expect(inviteReviewCommand(`check invite ${ref} thanks so much`)).toBe(ref); expect(inviteReviewCommand(`check invite ${ref} thank you so much!`)).toBe(ref);
  });
});
