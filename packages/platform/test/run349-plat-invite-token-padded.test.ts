import { describe, expect, test } from "vitest";
import { memberInvitationHash, newMemberInvitation } from "../src/invite-links.ts";

describe("plat-invite-token-padded", () => {
  test("plat-invite-token-padded", () => {
    const invite = newMemberInvitation("key", "ntwrk" as never);
    expect(memberInvitationHash("key", "ntwrk" as never, " " + invite.token + " ")).toBe(invite.tokenHash);
    expect(memberInvitationHash("key", "ntwrk" as never, "not a token")).toBeUndefined();
  });
});
