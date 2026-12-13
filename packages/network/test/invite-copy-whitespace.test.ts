import { describe, expect, it } from "vitest";
import { copy } from "../src/copy.ts";

describe("invite copy whitespace slots", () => {
  it("blank friend/reference/link slots fall back instead of printing empty", () => {
    expect(copy.inviteSent("  ")).toContain("invite link for your friend.");
    expect(copy.invitesNotOpen(" ")).toContain("nothing went to your friend.");
    expect(copy.inviteeJoined("")).toContain("Your friend just joined.");
    expect(copy.inviteInReview("   ")).toBe("Your invite is waiting for review.");
    expect(copy.forwardInvite("   ")).toBe("I couldn't make an invite link right now.");
  });
  it("normal inputs are unchanged", () => {
    expect(copy.inviteSent("Maya")).toContain("invite link for Maya.");
    expect(copy.inviteInReview("mir_abc")).toContain("reply CHECK INVITE mir_abc.");
    expect(copy.forwardInvite("https://x.test/i")).toBe("You can forward this invite link:\nhttps://x.test/i");
  });
});
