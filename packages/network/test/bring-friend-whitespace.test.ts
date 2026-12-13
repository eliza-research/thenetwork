import { describe, expect, it } from "vitest";
import { buildBringAFriendInviteCopy } from "../src/copy.ts";

describe("buildBringAFriendInviteCopy whitespace slots", () => {
  it("a whitespace-only plan label is omitted, not 'bring a +1 for ?'", () => {
    expect(buildBringAFriendInviteCopy({ planLabel: "   " })).toContain("Want to bring a +1?");
    expect(buildBringAFriendInviteCopy({ planLabel: " the picnic " })).toContain("Want to bring a +1 for the picnic?");
  });
  it("a whitespace-only invite link asks for the vouch instead of promising an empty link", () => {
    const text = buildBringAFriendInviteCopy({ friendName: "Maya", inviteLink: "   " });
    expect(text).toContain("tell me how long and how well you've known them");
    expect(text).not.toContain("invite link for Maya:");
  });
  it("a real link is unchanged", () => {
    expect(buildBringAFriendInviteCopy({ friendName: "Maya", planLabel: "the picnic", inviteLink: "https://x.test/i" }))
      .toBe("Here is a personal +1 invite link for Maya for the picnic: https://x.test/i");
  });
});
