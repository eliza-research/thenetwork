import { describe, expect, test } from "vitest";
import { listMemberInvitationReviews, storeMemberInvitation } from "../src/invite-links.ts";

describe("platform-invite-review-reasons-alias", () => {
  test("platform-invite-review-reasons-alias", () => {
    const row = { id: "mir_" + "0".repeat(32), inviter_member_id: "p1", relationship: "friend", duration_months: 6, depth: "well", review_reasons: ["burst"], requested_at: new Date(0), expires_at: new Date(1000) };
    const tx = (async () => [row]) as never;
    const [review] = await listMemberInvitationReviews(tx, "slop", 1);
    (review!.reviewReasons as string[]).push("weak_vouch");
    expect(row.review_reasons).toEqual(["burst"]);
  });
});
