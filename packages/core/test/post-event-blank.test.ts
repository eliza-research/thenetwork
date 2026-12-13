import { describe, expect, test } from "vitest";
import { buildPostEventExternalInviteMessage } from "../src/externalEvents.ts";
describe("buildPostEventExternalInviteMessage blank slots", () => {
  test("blank title and venue fall back", () => {
    const gate = { eventCompleted: true, networkFeedbackPositive: true, safetyFlag: false, attendeeAge: 30, optedOut: false, banned: false, alreadyMember: false, invitesSent: 0, safeFollowupWindow: true };
    const out = buildPostEventExternalInviteMessage(gate, { attendeeFirstName: "Maya", eventTitle: "  ", venueName: " ", anchorFirstName: "Sam", inviteUrl: "https://example.com/invite" });
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.text).toContain("thanks for coming to our event at the venue!");
      expect(out.text).not.toContain("to  at");
    }
  });
});
