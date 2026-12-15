import { describe, expect, test } from "vitest";
import { decideMemberInvitationReview, isMemberInvitationReviewId } from "../src/invite-links.ts";

describe("plat-invite-review-id-uppercase", () => {
  test("plat-invite-review-id-uppercase", () => {
    expect(isMemberInvitationReviewId("MIR_" + "A".repeat(32))).toBe(true);
    expect(isMemberInvitationReviewId("mir_" + "a".repeat(32))).toBe(true);
    expect(isMemberInvitationReviewId("mir_" + "a".repeat(31))).toBe(false);
  });
  test("run350 follow-up", async () => {
    const seen: unknown[] = [];
    const tx = ((strings: TemplateStringsArray, ...values: unknown[]) => { seen.push(...values); return Promise.resolve([{ id: "mir_" + "a".repeat(32) }]); }) as never;
    await expect(decideMemberInvitationReview(tx, "friends" as never, "MIR_" + "A".repeat(32), "approve", "staff1", 1000)).resolves.toBe(true);
    expect(seen).toContain("mir_" + "a".repeat(32));
    expect(seen).not.toContain("MIR_" + "A".repeat(32));
  });
});

