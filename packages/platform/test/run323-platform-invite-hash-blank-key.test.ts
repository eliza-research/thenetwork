import { describe, expect, test } from "vitest";
import { memberInvitationHash, newMemberInvitation } from "../src/invite-links.ts";

describe("platform-invite-hash-blank-key", () => {
  test("platform-invite-hash-blank-key", () => {
    const inv = newMemberInvitation("key", "slop"); expect(memberInvitationHash(" ", "slop", inv.token)).toBeUndefined();
    const inv2 = newMemberInvitation("key", "slop"); expect(memberInvitationHash("key", "slop", inv2.token)).toBe(inv2.tokenHash);
  });
});
