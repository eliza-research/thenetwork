import { describe, expect, test } from "vitest";
import { buildPostEventExternalInviteMessage } from "../src/externalEvents.ts";
const gate = { eventCompleted: true, networkFeedbackPositive: true, safetyFlag: false, attendeeAge: 28, optedOut: false, banned: false, alreadyMember: false, invitesSent: 0, safeFollowupWindow: true };
describe("buildPostEventExternalInviteMessage blank slots", () => {
  test("blank title and venue fall back", () => {
    const res = buildPostEventExternalInviteMessage(gate, {
      attendeeFirstName: "Devon", eventTitle: "  ", venueName: " ", anchorFirstName: "Maya",
      inviteUrl: "https://friends.help/join/demo-1234567890",
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.text).toContain("the meetup");
      expect(res.text).toContain("the venue");
      expect(res.text).not.toContain("coming to  at !");
    }
  });
  test("controls: real title and venue print as before", () => {
    const res = buildPostEventExternalInviteMessage(gate, {
      attendeeFirstName: "Devon", eventTitle: "Sketch Walk", venueName: "Central Park", anchorFirstName: "Maya",
      inviteUrl: "https://friends.help/join/demo-1234567890",
    });
    expect(res.ok && res.text).toContain("Sketch Walk");
  });
});
