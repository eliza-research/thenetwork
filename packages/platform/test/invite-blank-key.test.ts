import { describe, expect, it } from "vitest";
import { memberInvitationHash, newMemberInvitation } from "../src/invite-links.ts";
describe("member invitation key", () => {
  it("a blank key hashes nothing and issues nothing", () => {
    const issued = newMemberInvitation("secret", "friends" as never);
    expect(memberInvitationHash("", "friends" as never, issued.token)).toBeUndefined();
    expect(memberInvitationHash("secret", "friends" as never, issued.token)).toBe(issued.tokenHash);
    expect(() => newMemberInvitation(" ", "friends" as never)).toThrow(/non-empty/);
  });
});
