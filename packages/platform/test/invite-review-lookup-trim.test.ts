import { describe, expect, test } from "vitest";
import { decideMemberInvitationReview, isMemberInvitationReviewId, memberInvitationReviewStatus } from "../src/invite-links.ts";
describe("invitation review lookup trimming", () => {
  test("padded ids reach the query trimmed", async () => {
    const reviewId = `mir_${"a".repeat(32)}`;
    expect(isMemberInvitationReviewId(` ${reviewId} `)).toBe(true);
    const calls: unknown[][] = [];
    const tx = ((_strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push(values);
      return Promise.resolve(calls.length === 1 ? [{ state: "pending" }] : [{ id: reviewId }]);
    }) as never;
    const status = await memberInvitationReviewStatus(tx, "ntwrk" as never, ` ${reviewId} `, " m1 ", 1000);
    expect(status).toBe("pending");
    expect(calls[0]).toContain(reviewId);
    expect(calls[0]).toContain("m1");
    expect(await decideMemberInvitationReview(tx, "ntwrk" as never, ` ${reviewId} `, "approve", " staff1 ", 1000)).toBe(true);
    expect(calls[1]).toContain(reviewId);
    expect(calls[1]).toContain("staff1");
  });
});
