import { describe, expect, it } from "vitest";
import {
  buildBringAFriendInviteCopy,
  formatCrossDomainBridge,
  formatExternalFlakeRecovery,
  formatPartialGroupTwoPersonPivot,
} from "../src/copy.ts";

describe("copy blank slots", () => {
  it("a whitespace when/venue does not print empty slots in the two-person pivot", () => {
    expect(formatPartialGroupTwoPersonPivot("  ", "  ")).toBe(
      "Up for a meetup one-on-one soon? Reply yes if it works for you. I'll confirm if you both say yes.",
    );
    expect(formatPartialGroupTwoPersonPivot("Saturday", "Cafe Luna", { activity: "coffee" })).toContain(
      "one-on-one Saturday at Cafe Luna?",
    );
  });

  it("whitespace activity/venue are omitted in flake recovery, like absent ones", () => {
    expect(formatExternalFlakeRecovery({ activity: " ", venue: " " })).toBe(formatExternalFlakeRecovery({}));
    expect(formatExternalFlakeRecovery({ activity: "trivia", venue: "Bar Nine" })).toContain(
      "external RSVPs for trivia at Bar Nine flaked",
    );
  });

  it("a whitespace plan label is omitted and a blank invite link is not sent", () => {
    expect(buildBringAFriendInviteCopy({ planLabel: " " })).toBe(buildBringAFriendInviteCopy({}));
    expect(buildBringAFriendInviteCopy({ friendName: "Maya", inviteLink: "  " })).toContain(
      "tell me how long and how well you've known them",
    );
    expect(
      buildBringAFriendInviteCopy({ planLabel: "Saturday trivia", friendName: "Maya", inviteLink: "https://x.test/i/1" }),
    ).toContain("for Maya for Saturday trivia: https://x.test/i/1");
  });

  it("a whitespace brand name falls back in the cross-domain bridge", () => {
    expect(formatCrossDomainBridge("work", { brandName: " " })).toContain("work intros on the Network?");
    expect(formatCrossDomainBridge("work", { brandName: "friends.help" })).toContain("work intros on friends.help?");
  });
});
