import { describe, expect, test } from "vitest";
import { buildPostEventExternalInviteMessage } from "../src/externalEvents.ts";

const gate = {
  eventCompleted: true,
  networkFeedbackPositive: true,
  safetyFlag: false,
  attendeeAge: 28,
  optedOut: false,
  banned: false,
  alreadyMember: false,
  invitesSent: 0,
  safeFollowupWindow: true,
};

const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function invite(eventTitle: string, venueName: string) {
  return buildPostEventExternalInviteMessage(gate, {
    attendeeFirstName: "Devon",
    eventTitle,
    venueName,
    anchorFirstName: "Maya",
    inviteUrl: "https://friends.help/join/demo-1234567890",
  });
}

describe("post-event external invite copy", () => {
  test("the title cut never splits a character", () => {
    const result = invite(`${"a".repeat(59)}\u{1F600} board games night`, "Community hall");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.text).toContain("thanks for coming to");
      expect(result.text).not.toMatch(loneSurrogate);
    }
  });

  test("the venue cut never splits a character", () => {
    const result = invite("Board games night", `${"b".repeat(49)}\u{1F600} community hall`);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.text).toContain("thanks for coming to");
      expect(result.text).not.toMatch(loneSurrogate);
    }
  });

  test("an emoji inside the limit is kept whole", () => {
    const result = invite("Board games \u{1F600} night", "Community hall");
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.text).toContain("Board games \u{1F600} night");
  });
});
