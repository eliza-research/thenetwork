import { describe, expect, test } from "vitest";
import { listMemberInvitationReviews, storeMemberInvitation } from "../src/invite-links.ts";

describe("platform-invite-store-expired-window", () => {
  test("platform-invite-store-expired-window", () => {
    const tx = (async () => { throw new Error("must not write"); }) as never;
    await expect(storeMemberInvitation(tx, "slop", { tokenHash: "h", inviterMemberId: "p1" }, "friend", 1000, 1000)).rejects.toThrow();
  });
});
