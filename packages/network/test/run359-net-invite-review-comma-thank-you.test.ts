import { describe, expect, test } from "vitest";
import { inviteReviewCommand } from "../src/invitation.ts";

describe("net-invite-review-comma-thank-you", () => {
  test("net-invite-review-comma-thank-you", () => {
    expect(inviteReviewCommand("check invite mir_0123456789abcdef0123456789abcdef, thank you!")).toBe("mir_0123456789abcdef0123456789abcdef");
  });
});
