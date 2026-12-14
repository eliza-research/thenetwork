import { describe, expect, test } from "vitest";
import { buildBringAFriendInviteCopy } from "../src/copy.ts";

describe("net-bring-friend-blank-link", () => {
  test("net-bring-friend-blank-link", () => {
    expect(buildBringAFriendInviteCopy({ friendName: "Maya", inviteLink: " " })).toContain("how long and how well");
    expect(buildBringAFriendInviteCopy({ friendName: "Maya", inviteLink: " https://example.test/invite " })).toContain("https://example.test/invite");
  });
});
