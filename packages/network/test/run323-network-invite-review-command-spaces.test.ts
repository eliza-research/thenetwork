import { describe, expect, test } from "vitest";
import { inviteReviewCommand } from "../src/invitation.ts";

describe("network-invite-review-command-spaces", () => {
  test("network-invite-review-command-spaces", () => {
    expect(inviteReviewCommand(`check  invite mir_${"a".repeat(32)}`)).toBe(`mir_${"a".repeat(32)}`);
    expect(inviteReviewCommand(`please check invite mir_${"b".repeat(32)} thanks`)).toBe(`mir_${"b".repeat(32)}`);
  });
});
