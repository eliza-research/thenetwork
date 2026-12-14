import { describe, expect, test } from "vitest";
import { decideMemberInvitationReview } from "../src/invite-links.ts";

describe("platform-invite-review-unknown-decision", () => {
  test("platform-invite-review-unknown-decision", () => {
    const tx = async () => { throw new Error("must not write"); }; await expect(decideMemberInvitationReview(tx as never, "slop", "mir_x", "maybe" as never, "rev", 1000)).resolves.toBe(false);
    const tx2 = async () => [{ id: "x" }]; await expect(decideMemberInvitationReview(tx2 as never, "slop", "mir_x", "approve", "rev", 1000)).resolves.toBe(true);
  });
});
